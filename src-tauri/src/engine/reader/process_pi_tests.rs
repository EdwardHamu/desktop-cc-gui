use super::*;
use crate::engine::{deliver_to_idle_followup, reserve_chat_run};
use futures_util::FutureExt;
use serde_json::json;
use std::process::Stdio;

struct Quiet;
impl event_sink::Emit for Quiet {
    fn emit_json(&self, _: &str, _: &str) {}
}

struct Parked {
    ctx: RunContext,
    state: TurnState,
    output: Output,
    control: Control,
    exit: tokio::sync::oneshot::Sender<()>,
}

impl Parked {
    fn new(script: &str) -> Self {
        let mut child = Command::new("node")
            .args(["-e", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pid = child.id().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stdin = Arc::new(TokioMutex::new(child.stdin.take()));
        let child = Arc::new(TokioMutex::new(child));
        let registry = Arc::new(ProcessRegistry::default());
        let (killed, _) = reserve_chat_run(&registry, "pi", Some("s"), "old", true, None).unwrap();
        registry
            .activate_launch("old", &killed, Some("s"), |entry| {
                entry.pid = pid;
                entry.child = Some(child.clone());
                entry.stdin = Some(stdin);
            })
            .unwrap();
        reserve_chat_run(&registry, "pi", Some("s"), "next", false, Some("old")).unwrap();
        let ctx = RunContext {
            core: TurnCore {
                sink: event_sink::EventSink::new(Arc::new(Quiet)),
                registry,
                engine_id: "pi".into(),
                run_id: "old".into(),
                db: None,
                followup: Some(FollowupPrefs {
                    engine: "pi".into(),
                    workspace: Default::default(),
                    bin: "pi".into(),
                    signature: Some([1; 32]),
                    provider_id: None,
                    studio: None,
                }),
            },
            engine_impl: Box::new(crate::engine::pi_family::pi()),
            pid,
            preassigned_session_id: Some("s".into()),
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
        let mut state = TurnState::new(Some("s".into()));
        ctx.core
            .observe_pi(&mut state, &json!({"type":"agent_start"}), false);
        ctx.core
            .observe_pi(&mut state, &json!({"type":"agent_settled"}), false);
        state.pending_background_tasks = 1;
        ctx.core
            .dispatch_event(&mut state, EngineEvent::AgentSettled);
        let (exit, exit_rx) = tokio::sync::oneshot::channel();
        let output = Output {
            pipe: Pipe {
                reader: BufReader::new(stdout),
                line_buf: Vec::new(),
            },
            exit_rx,
            child_exited: false,
        };
        let control = open_control(&ctx);
        Self {
            ctx,
            state,
            output,
            control,
            exit,
        }
    }

    async fn step(&mut self) -> ReadAction {
        tokio::time::timeout(
            READER_SETTLE_GRACE,
            self.control
                .read(&mut self.ctx, &mut self.state, &mut self.output, None),
        )
        .await
        .expect("reader stopped making progress")
    }

    async fn rpc(&mut self, id: &str) {
        let frame = json!({
            "type":"extension_ui_request", "method":"input", "title":pi_studio::MARKER,
            "id":id, "placeholder":"no capability"
        });
        let (events, _) = parse_output(
            &self.ctx,
            &mut self.state,
            frame.to_string().into_bytes(),
            &mut self.control.pi,
            !matches!(self.control.frame, Frame::Idle),
            false,
        )
        .await
        .unwrap();
        assert!(events.is_empty());
    }

    async fn line(&mut self) -> Value {
        loop {
            match self.step().await {
                ReadAction::Line(line) => return serde_json::from_slice(&line).unwrap(),
                ReadAction::Again => {}
                ReadAction::Stop => panic!("reader stopped early"),
            }
        }
    }
}

const ECHO: &str = r#"
    require('readline').createInterface({input:process.stdin}).on('line', line => console.log(line));
"#;

#[tokio::test]
async fn studio_preempts_a_waiting_prompt_and_replies_in_order() {
    let mut p = Parked::new(ECHO);
    let registry = p.ctx.core.registry.clone();
    let parked = registry.awaiting_followup("s").unwrap();
    let stdin = registry.get("old").unwrap().stdin.unwrap();
    let guard = stdin.lock().await;
    let prompt = json!({"type":"prompt", "message":"你好 🚀"});
    let send = deliver_to_idle_followup(&registry, &parked, "next", Some(prompt.to_string()));
    tokio::pin!(send);
    assert!(send.as_mut().now_or_never().is_none());
    assert!(matches!(p.step().await, ReadAction::Again));
    assert!(matches!(p.control.frame, Frame::Waiting { .. }));
    assert!(p.step().now_or_never().is_none());
    for id in ["first", "second"] {
        p.rpc(id).await;
    }
    assert!(p.step().now_or_never().is_none());
    drop(guard);
    for id in ["first", "second"] {
        let reply = p.line().await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["type"], "extension_ui_response");
        assert!(reply["value"].as_str().unwrap().contains("unavailable"));
    }
    assert_eq!(p.line().await, prompt);
    while p.control.pi.writes.pending() {
        assert!(matches!(p.step().await, ReadAction::Again));
    }
    assert_eq!(send.await, Ok(true));
    assert_eq!(registry.get("s").unwrap().run_id, "next");
}

#[tokio::test]
async fn callback_or_stop_before_first_byte_does_not_steal_the_process() {
    for callback in [false, true] {
        let mut p = Parked::new(ECHO);
        let registry = p.ctx.core.registry.clone();
        let parked = registry.awaiting_followup("s").unwrap();
        let send = deliver_to_idle_followup(&registry, &parked, "next", Some("{}".into()));
        tokio::pin!(send);
        assert!(send.as_mut().now_or_never().is_none());
        assert!(matches!(p.step().await, ReadAction::Again));
        if callback {
            p.ctx
                .core
                .observe_pi(&mut p.state, &json!({"type":"agent_start"}), true);
        } else {
            assert!(registry.kill("next"));
        }
        assert!(p.step().now_or_never().is_none());
        assert_eq!(send.await.unwrap_err(), "CCGUI_FOLLOWUP_CHANGED");
        assert_eq!(registry.get("s").unwrap().run_id, "old");
        assert_eq!(registry.awaiting_followup("s").is_some(), !callback);
        p.rpc("still-live").await;
        assert_eq!(p.line().await["id"], "still-live");
    }
}

#[tokio::test]
async fn blocked_prompt_drains_stdout_and_never_splices_a_studio_reply() {
    // The child won't drain stdin until the reader drains a full stdout
    // pipe. No timing assumption about the OS scheduling either end.
    let mut p = Parked::new(
        r#"
        process.stdin.once('data', chunk => {
            process.stdin.pause();
            process.stdout.write(JSON.stringify({pad:'x'.repeat(1024*1024)})+'\n', () => {
                process.stdin.unshift(chunk);
                require('readline').createInterface({input:process.stdin}).on('line', line => console.log(line));
            });
        });
    "#,
    );
    let registry = p.ctx.core.registry.clone();
    let parked = registry.awaiting_followup("s").unwrap();
    let prompt = json!({"type":"prompt","message":"x".repeat(4*1024*1024)});
    let send = deliver_to_idle_followup(&registry, &parked, "next", Some(prompt.to_string()));
    tokio::pin!(send);
    assert!(send.as_mut().now_or_never().is_none());
    assert_eq!(p.line().await["pad"].as_str().unwrap().len(), 1024 * 1024);
    assert!(p.control.frame.pi_partial());
    assert_eq!(registry.get("s").unwrap().run_id, "old");
    p.rpc("during-write").await;
    assert_eq!(p.line().await, prompt);
    assert_eq!(p.line().await["id"], "during-write");
    assert_eq!(send.await, Ok(true));
}

#[tokio::test]
async fn automatic_callback_settles_the_old_owner_before_the_prompt_commits() {
    let mut p = Parked::new(ECHO);
    let registry = p.ctx.core.registry.clone();
    let parked = registry.awaiting_followup("s").unwrap();
    let prompt = json!({"type":"prompt", "message":"next"});
    let send = deliver_to_idle_followup(&registry, &parked, "next", Some(prompt.to_string()));
    tokio::pin!(send);
    assert!(send.as_mut().now_or_never().is_none());
    while !matches!(p.control.frame, Frame::PiStaged { .. }) {
        assert!(matches!(p.step().await, ReadAction::Again));
    }
    p.ctx
        .core
        .observe_pi(&mut p.state, &json!({"type":"agent_start"}), true);
    assert!(p.step().now_or_never().is_none());
    assert_eq!(registry.get("s").unwrap().run_id, "old");
    assert!(send.as_mut().now_or_never().is_none());
    p.ctx
        .core
        .observe_pi(&mut p.state, &json!({"type":"agent_settled"}), true);
    p.ctx
        .core
        .dispatch(&mut p.state, EngineEvent::AgentSettled, true);
    assert_eq!(p.line().await, prompt);
    while p.control.pi.writes.pending() {
        assert!(matches!(p.step().await, ReadAction::Again));
    }
    assert_eq!(send.await, Ok(true));
    assert_eq!(registry.get("s").unwrap().run_id, "next");
    assert!(!p.state.saw_done);
    assert!(!p.state.awaiting_followup);
}

#[tokio::test]
async fn callback_waiting_on_studio_can_preempt_a_staged_prompt_without_replay() {
    let mut p = Parked::new(ECHO);
    let registry = p.ctx.core.registry.clone();
    let parked = registry.awaiting_followup("s").unwrap();
    let prompt = json!({"id":"ccgui-prompt","type":"prompt","message":"do not run","images":[]});
    let send = deliver_to_idle_followup(&registry, &parked, "next", Some(prompt.to_string()));
    tokio::pin!(send);
    assert!(send.as_mut().now_or_never().is_none());
    while !matches!(p.control.frame, Frame::PiStaged { .. }) {
        assert!(matches!(p.step().await, ReadAction::Again));
    }
    p.ctx
        .core
        .observe_pi(&mut p.state, &json!({"type":"agent_start"}), true);
    p.rpc("callback").await;
    let barrier = p.line().await;
    assert_eq!(barrier["type"], "get_state");
    assert_eq!(barrier["id"], "ccgui-handoff-state");
    assert_eq!(p.line().await["id"], "callback");
    assert_eq!(send.await.unwrap_err(), "CCGUI_FOLLOWUP_CHANGED");
    assert_eq!(registry.get("s").unwrap().run_id, "old");
    assert!(!p.state.saw_error);
    assert!(!p.state.saw_done);
}

#[tokio::test]
async fn callback_question_also_releases_the_staged_pipe() {
    let mut p = Parked::new(ECHO);
    let registry = p.ctx.core.registry.clone();
    let parked = registry.awaiting_followup("s").unwrap();
    let compact = json!({"id":"ccgui-compact","type":"compact"});
    let send = deliver_to_idle_followup(&registry, &parked, "next", Some(compact.to_string()));
    tokio::pin!(send);
    assert!(send.as_mut().now_or_never().is_none());
    while !matches!(p.control.frame, Frame::PiWriting { .. }) {
        assert!(matches!(p.step().await, ReadAction::Again));
    }
    p.ctx
        .core
        .observe_pi(&mut p.state, &json!({"type":"agent_start"}), true);
    p.control
        .frame
        .note_control_request(&EngineEvent::Question {
            request_id: "ask".into(),
            tool_use_id: None,
            input: json!({}),
        });
    assert_eq!(p.line().await["type"], "get_state");
    while p.control.pi.writes.pending() {
        assert!(matches!(p.step().await, ReadAction::Again));
    }
    assert_eq!(send.await.unwrap_err(), "CCGUI_FOLLOWUP_CHANGED");
    assert!(registry
        .get("old")
        .unwrap()
        .stdin
        .unwrap()
        .try_lock()
        .is_ok());
}

#[tokio::test]
async fn exit_mid_write_closes_the_pipe_and_never_retries() {
    let mut p = Parked::new("process.stdin.once('data',()=>{process.stdin.pause();setInterval(()=>{},60000);console.log('{}')})");
    let registry = p.ctx.core.registry.clone();
    let stdin = registry.get("old").unwrap().stdin.unwrap();
    let parked = registry.awaiting_followup("s").unwrap();
    let payload = json!({"type":"prompt","message":"x".repeat(4*1024*1024)});
    let send = deliver_to_idle_followup(&registry, &parked, "next", Some(payload.to_string()));
    tokio::pin!(send);
    assert!(send.as_mut().now_or_never().is_none());
    assert_eq!(p.line().await, json!({}));
    p.rpc("pending").await;
    p.exit.send(()).unwrap();
    assert!(matches!(
        p.control
            .read(&mut p.ctx, &mut p.state, &mut p.output, None)
            .await,
        ReadAction::Again
    ));
    // The final brace has not been attempted, even EOF cannot parse a prompt.
    assert_eq!(send.await.unwrap_err(), "CCGUI_FOLLOWUP_CHANGED");
    assert!(p.state.saw_error);
    assert!(!p.control.pi.writes.pending());
    assert!(stdin.try_lock().unwrap().is_none());
}

#[tokio::test(start_paused = true)]
async fn studio_timeout_does_not_leave_a_writer_behind() {
    let mut p = Parked::new(ECHO);
    let stdin = p.ctx.core.registry.get("old").unwrap().stdin.unwrap();
    let guard = stdin.lock().await;
    p.rpc("expire").await;
    let writes = &mut p.control.pi.writes;
    assert!(writes.advance().now_or_never().is_none());
    tokio::time::advance(READER_SETTLE_GRACE).await;
    assert_eq!(writes.advance().await, Some(Err(pi_writes::REPLY_FAILED)));
    drop(guard);
    assert!(!writes.pending());
    assert!(stdin.try_lock().unwrap().is_some());
}

#[tokio::test]
async fn prepared_reply_cannot_retarget_a_replaced_pipe_or_replay_on_failure() {
    let mut p = Parked::new(ECHO);
    let registry = p.ctx.core.registry.clone();
    let stdin = registry.get("old").unwrap().stdin.unwrap();
    let guard = stdin.lock().await;
    p.rpc("once").await;
    let writes = &mut p.control.pi.writes;
    assert!(writes.advance().now_or_never().is_none());
    registry.set_stdin("old", Arc::new(TokioMutex::new(None)));
    drop(guard);
    assert_eq!(writes.advance().await, Some(Err(pi_writes::REPLY_FAILED)));
    assert!(!writes.pending());
    assert!(stdin.try_lock().unwrap().is_some());
}
