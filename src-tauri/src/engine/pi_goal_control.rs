//! Pi 1.10 dispatches an unknown /command as model input. Keep the text out
//! of stdin until this very RPC child confirms who owns the invocation.
use super::{registry::ProcessRegistry, SendRequest};
use serde_json::{json, Value};
use std::{sync::atomic::Ordering, sync::Arc, time::Duration};
use tokio::{
    io::AsyncWriteExt,
    sync::{mpsc, oneshot},
    time::{timeout, Instant},
};

const PREFIX: &str = "ccgui-goal-";
const CHECK: &str = "ccgui-goal-check";
const UNAVAILABLE: &str = "CCGUI_PI_GOAL_UNAVAILABLE";
const FAILED: &str = "CCGUI_PI_GOAL_FAILED";
const TIMEOUT: &str = "CCGUI_PI_GOAL_TIMEOUT";
const STALE: &str = "CCGUI_PI_GOAL_STALE";
const BUSY: &str = "CCGUI_PI_GOAL_BUSY";
const ABORT_FAILED: &str = "CCGUI_PI_GOAL_ABORT_FAILED";
const CONTROL_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) fn is_goal(engine: &str, req: &SendRequest) -> bool {
    engine == "pi" && req.prompt.split_whitespace().next() == Some("/goal")
}

pub(super) fn launch_goal(engine: &str, req: &SendRequest) -> Option<String> {
    is_goal(engine, req).then(|| req.prompt.clone())
}

pub(super) fn preflight() -> Value {
    json!({"type":"get_commands","id":CHECK})
}

// Use package provenance, not a description, substring or same-named template.
// Pi reports the original npm specifier, possibly including a version/tag.
fn installed(frame: &Value) -> bool {
    let Some(commands) = frame["data"]["commands"].as_array() else {
        return false;
    };
    let mut matches = commands
        .iter()
        .filter(|c| c["name"] == "goal" && c["source"] == "extension");
    let Some(command) = matches.next() else {
        return false;
    };
    let source = &command["sourceInfo"];
    matches.next().is_none()
        && source["origin"] == "package"
        && source["scope"] == "user"
        && source["source"].as_str().is_some_and(|spec| {
            spec == "npm:@narumitw/pi-goal"
                || spec
                    .strip_prefix("npm:@narumitw/pi-goal@")
                    .is_some_and(|version| {
                        !version.is_empty()
                            && version
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || b".-+^~".contains(&c))
                    })
        })
}

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Pause,
    Terminate,
    Resume,
}

pub(crate) struct Control {
    root: std::path::PathBuf,
    action: Action,
    reply: oneshot::Sender<Result<(), String>>,
    deadline: Instant,
}

#[tauri::command]
pub async fn pi_goal_control(
    state: tauri::State<'_, crate::AppState>,
    workspace_path: String,
    session_id: String,
    run_id: String,
    action: String,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    let root = tauri::async_runtime::spawn_blocking(move || {
        super::pi_goal::control_root(&db, &workspace_path)
    })
    .await
    .map_err(|e| e.to_string())??;
    let action = match action.as_str() {
        "pause" => Action::Pause,
        "terminate" => Action::Terminate,
        "resume" => Action::Resume,
        _ => return Err(FAILED.into()),
    };
    let (reply, result) = oneshot::channel();
    let deadline = Instant::now() + CONTROL_TIMEOUT;
    state
        .processes
        .6
        .lock()
        .map_err(|_| STALE)?
        .get(&(session_id, run_id))
        .ok_or(STALE)?
        .try_send(Control {
            root,
            action,
            reply,
            deadline,
        })
        .map_err(|_| BUSY)?;
    tokio::time::timeout_at(deadline, result)
        .await
        .map_err(|_| TIMEOUT)?
        .map_err(|_| STALE)?
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Status {
    #[default]
    Other,
    Active,
    Waiting,
    Paused,
}

impl Status {
    fn parse(value: &Value) -> Self {
        match value.as_str().unwrap_or_default() {
            "waiting" => Self::Waiting,
            s if s == "paused" || s.starts_with("paused ") => Self::Paused,
            s if s == "active" || s.starts_with("active ") || s.ends_with(" tok left") => {
                Self::Active
            }
            _ => Self::Other,
        }
    }

    fn accepts(self, action: Action) -> bool {
        match action {
            Action::Resume => matches!(self, Self::Waiting | Self::Paused),
            Action::Pause | Action::Terminate => matches!(self, Self::Active | Self::Waiting),
        }
    }
}

#[derive(PartialEq, Clone, Copy)]
enum Phase {
    Check,
    Prompt,
    Start,
    Abort,
}

struct Pending {
    control: Option<Control>,
    message: String,
    phase: Phase,
    id: String,
    deadline: Instant,
    confirmed: bool,
    failed: bool,
    started: bool,
}

impl Pending {
    fn new(message: String, control: Option<Control>) -> Self {
        Self {
            deadline: control
                .as_ref()
                .map_or_else(|| Instant::now() + Duration::from_secs(30), |c| c.deadline),
            id: if control.is_some() {
                Self::next_id()
            } else {
                CHECK.into()
            },
            message,
            control,
            phase: Phase::Check,
            confirmed: false,
            failed: false,
            started: false,
        }
    }

    fn next_id() -> String {
        format!("{PREFIX}{}", uuid::Uuid::new_v4())
    }

    fn verb(&self) -> &str {
        self.message.split_whitespace().nth(1).unwrap_or_default()
    }

    // A command handler may throw, decline or warn and Pi still responds
    // "handled". Require the corresponding positive pi-goal 0.58 notification.
    // Do not send raw extension diagnostics (which can echo the goal) to logs.
    fn notify(&mut self, frame: &Value) {
        let msg = frame["message"].as_str().unwrap_or_default();
        let success = match self.verb() {
            "pause" => msg.starts_with("Goal paused: "),
            "clear" | "stop" => msg.starts_with("Goal cleared: "),
            "edit" => msg.starts_with("Goal updated: "),
            "resume" => msg.starts_with("Goal resumed from "),
            "status" => msg.starts_with("Goal: ") || msg.starts_with("Usage: /goal <objective>"),
            _ => msg.starts_with("Goal started: ") || msg.starts_with("Goal replaced: "),
        };
        self.confirmed |= success;
        self.failed |= frame["notifyType"] == "error"
            || (!success
                && (frame["notifyType"] == "warning"
                    || msg == "No active goal."
                    || msg.starts_with("Goal kept: ")));
    }

    fn advance(&mut self, frame: &Value, status: Status) -> Result<Step, &'static str> {
        if frame["type"] == "agent_start" && matches!(self.phase, Phase::Prompt | Phase::Start) {
            self.started = true;
            if self.phase == Phase::Start {
                return Ok(Step::Complete);
            }
        }
        if matches!(self.phase, Phase::Prompt | Phase::Start) {
            if frame["type"] == "extension_error"
                && (frame["extensionPath"] == "command:goal"
                    || frame["event"] == "send_user_message")
            {
                return Err(FAILED);
            }
            if frame["type"] == "extension_ui_request" && frame["method"] == "notify" {
                self.notify(frame);
                if self.phase == Phase::Start && self.failed {
                    return Err(FAILED);
                }
            }
        }
        if frame["type"] != "response" || frame["id"] != self.id || self.phase == Phase::Start {
            return Ok(Step::Ignore);
        }
        let success = frame["success"] == true;
        match self.phase {
            Phase::Check => {
                if !success || frame["command"] != "get_commands" || !installed(frame) {
                    return Err(UNAVAILABLE);
                }
                if self
                    .control
                    .as_ref()
                    .is_some_and(|c| !status.accepts(c.action))
                {
                    return Err(STALE);
                }
                self.phase = Phase::Prompt;
                self.id = Self::next_id();
                if self.control.is_none() {
                    // Replacing an existing goal can open Pi's confirm dialog.
                    self.deadline = Instant::now() + Duration::from_secs(300);
                }
                Ok(Step::Write(
                    json!({"type":"prompt","id":self.id,"message":self.message}),
                ))
            }
            Phase::Prompt => {
                if !success
                    || frame["command"] != "prompt"
                    || frame["data"]["disposition"] != "handled"
                    || self.failed
                    || !self.confirmed
                {
                    return Err(FAILED);
                }
                if self
                    .control
                    .as_ref()
                    .is_some_and(|c| c.action == Action::Terminate)
                {
                    self.phase = Phase::Abort;
                    self.id = Self::next_id();
                    return Ok(Step::Write(json!({"type":"abort","id":self.id})));
                }
                // Pi's extension sendUserMessage is fire-and-forget. "handled"
                // can precede agent_start, or even a failed model preflight.
                let needs_start = match self.verb() {
                    "pause" | "status" | "stop" | "clear" => false,
                    "edit" => status == Status::Active,
                    _ => true,
                };
                if needs_start && !self.started {
                    self.phase = Phase::Start;
                    if self.control.is_none() {
                        self.deadline = Instant::now() + Duration::from_secs(60);
                    }
                    Ok(Step::Ignore)
                } else {
                    Ok(Step::Complete)
                }
            }
            Phase::Abort if success && frame["command"] == "abort" => Ok(Step::Complete),
            Phase::Abort => Err(ABORT_FAILED),
            Phase::Start => unreachable!(),
        }
    }
}

enum Step {
    Ignore,
    Write(Value),
    Complete,
}

pub(super) enum Outcome {
    Pass,
    Consume,
    Settle,
    Error(&'static str),
}

struct Route {
    registry: Arc<ProcessRegistry>,
    key: (String, String),
    // The per-reservation token is shared by both registry aliases. A late
    // response must not authorize a replacement, even if it reused both IDs.
    generation: Arc<std::sync::atomic::AtomicBool>,
    tx: mpsc::Sender<Control>,
    rx: mpsc::Receiver<Control>,
}

impl Drop for Route {
    fn drop(&mut self) {
        if let Ok(mut routes) = self.registry.6.lock() {
            if routes
                .get(&self.key)
                .is_some_and(|s| s.same_channel(&self.tx))
            {
                routes.remove(&self.key);
            }
        }
    }
}

pub(super) struct GoalRpc {
    pending: Option<Pending>,
    status: Status,
    route: Option<Route>,
}

impl GoalRpc {
    pub(super) fn new(message: Option<String>) -> Self {
        Self {
            pending: message.map(|s| Pending::new(s, None)),
            status: Status::Other,
            route: None,
        }
    }

    pub(super) fn pending(&self) -> bool {
        self.pending.is_some()
    }

    pub(super) fn deadline(&self) -> Option<Instant> {
        self.pending.as_ref().map(|p| p.deadline)
    }

    // Rotate the channel on a parked handoff. A queued action cannot move
    // across run IDs, and dropping an aborted reader also drops all waiters.
    pub(super) fn bind(
        &mut self,
        registry: &Arc<ProcessRegistry>,
        run: &str,
        session: Option<&str>,
        generation: &Arc<std::sync::atomic::AtomicBool>,
    ) {
        if self
            .route
            .as_ref()
            .is_some_and(|r| r.key.1 == run && Some(r.key.0.as_str()) == session)
        {
            return;
        }
        self.route = None;
        if let Some(session) = session {
            let key = (session.to_owned(), run.to_owned());
            let (tx, rx) = mpsc::channel(1);
            if let Ok(mut routes) = registry.6.lock() {
                routes.insert(key.clone(), tx.clone());
                self.route = Some(Route {
                    registry: Arc::clone(registry),
                    generation: Arc::clone(generation),
                    key,
                    tx,
                    rx,
                });
            }
        }
    }

    pub(super) async fn recv(&mut self) -> Option<Control> {
        self.route.as_mut()?.rx.recv().await
    }

    pub(super) async fn control(
        &mut self,
        control: Control,
        parked: bool,
        workspace: &std::path::Path,
    ) {
        if !super::pi_goal::same_path(workspace, &control.root)
            || self.pending.is_some()
            || !self.status.accepts(control.action)
            || (control.action == Action::Resume && !parked)
        {
            let error = if self.pending.is_some() { BUSY } else { STALE };
            let _ = control.reply.send(Err(error.into()));
            return;
        }
        let message = if control.action == Action::Resume {
            "/goal resume"
        } else {
            "/goal pause"
        };
        let pending = Pending::new(message.into(), Some(control));
        let frame = json!({"type":"get_commands","id":pending.id});
        self.pending = Some(pending);
        self.write(frame).await;
    }

    async fn write(&mut self, frame: Value) -> Outcome {
        let result = self.send(frame).await;
        match result {
            Ok(()) => Outcome::Consume,
            Err(e) => self.fail(e),
        }
    }

    async fn send(&self, frame: Value) -> Result<(), &'static str> {
        let route = self.route.as_ref().ok_or(STALE)?;
        let pending = self.pending.as_ref().ok_or(STALE)?;
        let entry = route.registry.get(&route.key.0).ok_or(STALE)?;
        if entry.run_id != route.key.1
            || entry.child.is_none()
            || !Arc::ptr_eq(&route.generation, &entry.killed)
            || entry.killed.load(Ordering::SeqCst)
        {
            return Err(STALE);
        }
        let stdin = entry.stdin.ok_or(STALE)?;
        // The reader also drives pending Studio responses. Never wait here
        // for a write that needs this same reader to make progress.
        let mut guard = stdin.try_lock().map_err(|_| BUSY)?;
        let writer = guard.as_mut().ok_or(STALE)?;
        let line = format!("{frame}\n");
        if pending
            .control
            .as_ref()
            .is_some_and(|c| c.reply.is_closed())
            || Instant::now() >= pending.deadline
        {
            return Err(TIMEOUT);
        }
        if !matches!(
            timeout(Duration::from_secs(3), writer.write_all(line.as_bytes())).await,
            Ok(Ok(()))
        ) {
            // A partial frame must never be joined to another control line.
            *guard = None;
            return Err(FAILED);
        }
        Ok(())
    }

    fn fail(&mut self, error: &'static str) -> Outcome {
        let Some(pending) = self.pending.take() else {
            return Outcome::Consume;
        };
        if let Some(control) = pending.control {
            let error = if pending.phase == Phase::Abort {
                ABORT_FAILED
            } else {
                error
            };
            let _ = control.reply.send(Err(error.into()));
            Outcome::Consume
        } else {
            Outcome::Error(error)
        }
    }

    pub(super) fn expired(&mut self) -> Outcome {
        self.fail(TIMEOUT)
    }

    pub(super) fn eof(&mut self) -> Outcome {
        self.fail(FAILED)
    }

    pub(super) async fn observe(&mut self, frame: &Value) -> Outcome {
        let private = frame["type"] == "response"
            && frame["id"].as_str().is_some_and(|s| s.starts_with(PREFIX));
        if frame["type"] == "extension_ui_request"
            && frame["method"] == "setStatus"
            && frame["statusKey"] == "goal"
        {
            self.status = Status::parse(&frame["statusText"]);
        }
        if let Some(pending) = self.pending.as_mut() {
            // During a fresh gated launch no other prompt can be ours.
            // Do not let a missing/wrong ID reach the generic "handled" path.
            if pending.control.is_none()
                && frame["type"] == "response"
                && frame["command"] == "prompt"
                && frame["id"] != pending.id
            {
                return Outcome::Consume;
            }
            // A parked automatic callback won the race with resume. Decline
            // the action, but let the existing turn consume its agent_start.
            if frame["type"] == "agent_start"
                && pending.phase == Phase::Check
                && pending
                    .control
                    .as_ref()
                    .is_some_and(|c| c.action == Action::Resume)
            {
                self.fail(STALE);
                return Outcome::Pass;
            }
            if Instant::now() >= pending.deadline && private {
                return self.expired();
            }
            match pending.advance(frame, self.status) {
                Err(error) => return self.fail(error),
                Ok(Step::Write(frame)) => return self.write(frame).await,
                Ok(Step::Complete) => {
                    let pending = self.pending.take().unwrap();
                    if let Some(control) = pending.control {
                        let _ = control.reply.send(Ok(()));
                    } else if !pending.started {
                        return Outcome::Settle;
                    }
                }
                Ok(Step::Ignore) => {}
            }
        }
        // Including late, duplicated and failed replies. In particular never
        // feed a side-band prompt failure to the generic task-error parser.
        if private {
            Outcome::Consume
        } else {
            Outcome::Pass
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn commands(id: &str) -> Value {
        json!({"type":"response","command":"get_commands","id":id,"success":true,
        "data":{"commands":[{"name":"goal","source":"extension","sourceInfo":{
            "origin":"package","scope":"user","source":"npm:@narumitw/pi-goal@0.58.4",
            "path":"C:/pi/npm/node_modules/@narumitw/pi-goal/dist/index.ts"
        }}]}})
    }

    fn ack(id: &str) -> Value {
        json!({"type":"response","command":"prompt","id":id,"success":true,
             "data":{"disposition":"handled"}})
    }

    fn notify(message: &str, level: &str) -> Value {
        json!({"type":"extension_ui_request","method":"notify","message":message,"notifyType":level})
    }

    fn checked(message: &str, control: Option<Control>) -> Pending {
        let mut pending = Pending::new(message.into(), control);
        let response = commands(&pending.id);
        let step = pending.advance(&response, Status::Active).unwrap();
        let Step::Write(prompt) = step else {
            panic!("missing checked prompt")
        };
        assert_eq!(
            prompt,
            json!({"type":"prompt","id":pending.id,"message":message})
        );
        pending
    }

    // Run the production reader against a pipe, not just the frame reducer.
    // No Pi installation, user settings, or provider calls are involved.
    #[tokio::test]
    async fn pi_rpc_goal_owns_stdin_until_abort_ack() {
        use crate::engine::{
            event_sink, pi_family, reader, registry::ChildEntry, registry::FollowupPrefs,
        };
        use std::process::Stdio;
        use tokio::sync::Mutex;

        struct Sink;
        impl event_sink::Emit for Sink {
            fn emit_json(&self, _: &str, _: &str) {}
        }
        let server = r#"
const emit = frame => console.log(JSON.stringify(frame));
const status = statusText => emit({type:'extension_ui_request',method:'setStatus',statusKey:'goal',statusText});
const notify = message => emit({type:'extension_ui_request',method:'notify',notifyType:'info',message});
const mode = process.argv[1];
let finishPause;
require('readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,type,message,value} = JSON.parse(line);
  if(type==='extension_ui_response'){
    if(id!=='studio-pause' || !JSON.parse(value).error || !finishPause) process.exit(2);
    finishPause();
    finishPause = null;
  }
  const ack = data => emit({id,type:'response',command:type,success:true,data});
  if(type==='get_state') ack({sessionId:mode==='wrong'?'other':'session'});
  if(type==='get_commands') ack({commands:mode==='absent'?[]:[{name:'goal',source:'extension',
    sourceInfo:{origin:'package',scope:'user',source:'npm:@narumitw/pi-goal'}}]});
  if(type==='prompt'){
    if(mode!=='ok') require('fs').writeFileSync('unexpected-prompt','1');
    if(message==='/goal pause'){
      // Even a denied Studio request must be answered on this pipe while
      // the correlated Goal command is still waiting for its response.
      finishPause = () => {
        status('paused'); notify('Goal paused: test'); ack({disposition:'handled'});
        emit({type:'agent_end'}); emit({type:'agent_settled'});
      };
      emit({type:'extension_ui_request',method:'input',title:'ccgui:apps:v1',id:'studio-pause'});
    } else if(message==='/goal test'){
      notify('Goal started: test'); ack({disposition:'handled'});
      emit({type:'agent_start'}); status('active');
    }
  }
  if(type==='abort') ack();
});"#;
        for mode in ["ok", "absent", "wrong"] {
            let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            std::fs::create_dir(&dir).unwrap();
            let mut child = tokio::process::Command::new("node")
                .args(["-e", server, mode])
                .current_dir(&dir)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let stdout = child.stdout.take().unwrap();
            let payload = format!(
                "{}\n{}",
                json!({"type":"get_state","id":"ccgui-state"}),
                preflight()
            );
            let stdin = reader::spawn_stdin_writer(&mut child, Some(payload), true);
            let pid = child.id().unwrap();
            let registry = Arc::new(ProcessRegistry::default());
            let killed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let child = Arc::new(Mutex::new(child));
            let run_id = uuid::Uuid::new_v4().to_string();
            registry.insert(
                run_id.clone(),
                ChildEntry {
                    pid,
                    run_id: run_id.clone(),
                    child: Some(child.clone()),
                    killed: Arc::clone(&killed),
                    reader_abort: Arc::default(),
                    stdin,
                    questions: Arc::default(),
                    plans: Arc::default(),
                },
            );
            let (tx, mut rx) = mpsc::unbounded_channel();
            let sink = event_sink::EventSink::with_engine_observer(
                Arc::new(Sink),
                Arc::new(move |v| {
                    tx.send(v.clone()).unwrap();
                }),
            );
            let ctx = reader::RunContext {
                core: reader::TurnCore {
                    sink,
                    registry: registry.clone(),
                    engine_id: "pi".into(),
                    run_id: run_id.clone(),
                    db: None,
                    followup: Some(FollowupPrefs {
                        engine: "pi".into(),
                        workspace: dir.clone(),
                        bin: "pi".into(),
                        signature: None,
                        provider_id: None,
                        studio: None,
                    }),
                },
                engine_impl: Box::new(pi_family::pi()),
                pid,
                preassigned_session_id: None,
                initial_model: None,
                comparison_model: None,
                initial_effort: None,
                child,
                killed,
                cleanup_files: vec![],
                mcp_restore: None,
                stderr_buf: Arc::default(),
                stdout_plain_buf: Arc::default(),
                #[cfg(windows)]
                _tree_guard: None,
            };
            let reader = reader::run_process_reader(
                stdout,
                ctx,
                None,
                None,
                None,
                Some(("/goal test".into(), Some("session".into()))),
                None,
                #[cfg(windows)]
                None,
            );
            let client = async {
                let mut terminals = vec![];
                let mut controlled = false;
                while let Some(event) = rx.recv().await {
                    if event["data"]["status"] == "active" {
                        assert_eq!(mode, "ok");
                        let key = ("session".to_owned(), run_id.clone());
                        let (stale, rejected) = control(Action::Terminate);
                        registry.6.lock().unwrap()[&key].try_send(stale).unwrap();
                        assert_eq!(rejected.await.unwrap().unwrap_err(), STALE);
                        let (mut request, result) = control(Action::Terminate);
                        request.root = dir.clone();
                        registry.6.lock().unwrap()[&key].try_send(request).unwrap();
                        assert_eq!(result.await.unwrap(), Ok(()));
                        controlled = true;
                    }
                    if event["kind"] == "error" || event["kind"] == "done" {
                        terminals.push(event);
                    }
                }
                assert_eq!(terminals.len(), 1, "{terminals:?}");
                assert_eq!(controlled, mode == "ok");
                match mode {
                    "ok" => assert_eq!(terminals[0]["kind"], "done"),
                    "absent" => assert_eq!(terminals[0]["data"], UNAVAILABLE),
                    _ => assert_eq!(terminals[0]["data"], STALE),
                }
            };
            timeout(Duration::from_secs(10), async {
                tokio::join!(reader, client)
            })
            .await
            .unwrap();
            assert!(!dir.join("unexpected-prompt").exists());
            std::fs::remove_dir(&dir).unwrap();
            assert!(registry.6.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn only_the_registered_package_can_release_one_prompt() {
        for (pointer, value) in [
            ("/data/commands", json!([])),
            ("/data/commands/0/source", json!("prompt")),
            ("/data/commands/0/sourceInfo/scope", json!("project")),
            ("/data/commands/0/name", json!("goal2")),
            (
                "/data/commands/0/sourceInfo/source",
                json!("npm:@narumitw/pi-goal-fake"),
            ),
            ("/data/commands/0/sourceInfo/origin", json!("top-level")),
            ("/success", json!(false)),
            ("/command", json!("get_state")),
        ] {
            let mut frame = commands(CHECK);
            *frame.pointer_mut(pointer).unwrap() = value;
            let mut pending = Pending::new("/goal private".into(), None);
            assert!(matches!(
                pending.advance(&frame, Status::Other),
                Err(UNAVAILABLE)
            ));
        }
        let mut pending = Pending::new("/goal private".into(), None);
        assert!(matches!(
            pending.advance(&commands("unrelated"), Status::Other),
            Ok(Step::Ignore)
        ));
        let mut pending = checked("/goal private\n含中文🙂", None);
        assert!(matches!(
            pending.advance(&commands(CHECK), Status::Other),
            Ok(Step::Ignore)
        ));
    }

    #[tokio::test]
    async fn handled_can_precede_or_follow_the_first_model_turn() {
        for early in [true, false] {
            let mut rpc = GoalRpc::new(None);
            let pending = checked(
                if early {
                    "/goal resume"
                } else {
                    "/goal --tokens 400 hello"
                },
                None,
            );
            let handled = ack(&pending.id);
            rpc.pending = Some(pending);
            assert!(matches!(rpc.observe(&ack("wrong")).await, Outcome::Consume));
            assert!(rpc.pending());
            let start = json!({"type":"agent_start"});
            if early {
                assert!(matches!(rpc.observe(&start).await, Outcome::Pass));
            }
            let message = if early {
                "Goal resumed from paused: hi"
            } else {
                "Goal started: hello"
            };
            rpc.observe(&notify(message, "warning")).await;
            assert!(matches!(rpc.observe(&handled).await, Outcome::Consume));
            assert_eq!(rpc.pending(), !early);
            if !early {
                assert!(matches!(rpc.observe(&start).await, Outcome::Pass));
            }
            assert!(!rpc.pending());
            assert!(matches!(rpc.observe(&handled).await, Outcome::Consume));
        }
    }

    #[tokio::test]
    async fn command_only_needs_positive_evidence_and_rejects_failure_or_eof() {
        for (message, level, ok) in [
            ("Goal updated: changed", "info", true),
            ("No active goal.", "info", false),
            ("Goal token budget is still reached", "warning", false),
            ("Cannot reactivate /goal", "error", false),
            ("", "info", false),
        ] {
            let mut rpc = GoalRpc::new(None);
            let pending = checked("/goal edit changed", None);
            let handled = ack(&pending.id);
            rpc.pending = Some(pending);
            rpc.observe(&notify(message, level)).await;
            let outcome = rpc.observe(&handled).await;
            if ok {
                assert!(matches!(outcome, Outcome::Settle));
            } else {
                assert!(matches!(outcome, Outcome::Error(FAILED)));
            }
        }
        let mut rpc = GoalRpc::new(Some("/goal pause".into()));
        assert!(matches!(rpc.eof(), Outcome::Error(FAILED)));
        assert!(!rpc.pending());
    }

    fn control(action: Action) -> (Control, oneshot::Receiver<Result<(), String>>) {
        let (reply, rx) = oneshot::channel();
        (
            Control {
                root: Default::default(),
                action,
                reply,
                deadline: Instant::now() + CONTROL_TIMEOUT,
            },
            rx,
        )
    }

    #[tokio::test]
    async fn sideband_pause_never_settles_the_turn_and_terminate_waits_for_abort() {
        for action in [Action::Pause, Action::Terminate] {
            let (request, mut rx) = control(action);
            let mut p = checked("/goal pause", Some(request));
            let handled = ack(&p.id);
            p.advance(&notify("Goal paused: test", "info"), Status::Paused)
                .unwrap();
            if action == Action::Terminate {
                let Ok(Step::Write(abort)) = p.advance(&handled, Status::Paused) else {
                    panic!()
                };
                assert_eq!(abort["type"], "abort");
                assert_ne!(abort["id"], handled["id"]);
                assert!(rx.try_recv().is_err());
            }
            let mut rpc = GoalRpc::new(None);
            let reply = if action == Action::Pause {
                handled.clone()
            } else {
                json!({"type":"response","command":"abort","id":p.id,"success":true})
            };
            rpc.pending = Some(p);
            rpc.observe(&json!({"type":"agent_settled"})).await;
            assert!(rpc.pending());
            assert!(matches!(rpc.observe(&reply).await, Outcome::Consume));
            assert_eq!(rx.await.unwrap(), Ok(()));
            let mut late = handled;
            late["success"] = json!(false);
            assert!(matches!(rpc.observe(&late).await, Outcome::Consume));
        }
    }

    #[tokio::test]
    async fn live_routes_rotate_and_timeout_without_reusing_an_old_reply() {
        let mut rpc = GoalRpc::new(None);
        let registry = Arc::new(ProcessRegistry::default());
        let token = Arc::new(std::sync::atomic::AtomicBool::new(false));
        rpc.bind(&registry, "old", Some("session"), &token);
        let (request, rx) = control(Action::Pause);
        let tx = registry
            .6
            .lock()
            .unwrap()
            .get(&("session".into(), "old".into()))
            .unwrap()
            .clone();
        assert!(tx.try_send(request).is_ok());
        rpc.bind(&registry, "new", Some("session"), &token);
        assert!(rx.await.is_err());
        assert!(tx.is_closed());
        let (request, rx) = control(Action::Resume);
        rpc.status = Status::Waiting;
        rpc.control(request, false, std::path::Path::new("")).await;
        assert_eq!(rx.await.unwrap().unwrap_err(), STALE);
        assert!(Status::Paused.accepts(Action::Resume));
        assert!(Status::parse(&json!("400 tok left")).accepts(Action::Terminate));
        let (request, rx) = control(Action::Pause);
        rpc.pending = Some(Pending::new("/goal pause".into(), Some(request)));
        let late = commands(&rpc.pending.as_ref().unwrap().id);
        assert!(matches!(rpc.expired(), Outcome::Consume));
        assert_eq!(rx.await.unwrap().unwrap_err(), TIMEOUT);
        assert!(matches!(rpc.observe(&late).await, Outcome::Consume));
        drop(rpc);
        assert!(registry.6.lock().unwrap().is_empty());
    }
}
