use super::*;

use crate::engine::pi_goal_control::{GoalRpc, Outcome};
use crate::engine::pi_studio;
use crate::engine::reader::frame::Frame;
use crate::engine::registry::ToolPermissionDecision;

enum Input {
    Line(std::io::Result<LineRead>),
    Again,
    Acquired(Option<crate::engine::registry::StdinGuard>),
    Stage(Result<(), &'static str>),
    CommitPi,
}

enum ReadAction {
    Line(Vec<u8>),
    Again,
    Stop,
}

type ReplyTasks = tokio::task::JoinSet<(String, bool)>;

struct Output {
    pipe: Pipe,
    exit_rx: tokio::sync::oneshot::Receiver<()>,
    child_exited: bool,
}

struct Pipe {
    reader: BufReader<ChildStdout>,
    line_buf: Vec<u8>,
}

struct Control {
    poll: tokio::time::Interval,
    decisions: Option<tokio::sync::mpsc::Receiver<ToolPermissionDecision>>,
    declines: ReplyTasks,
    frame: Frame,
    usage: UsageMonitor,
    pi: PiControl,
}

struct PiControl {
    chat: bool,
    goal: GoalRpc,
    deferred_settlement: bool,
    expected_session: Option<String>,
    studio: Option<pi_studio::Bridge>,
    writes: pi_writes::PiWrites,
}

#[derive(Default)]
struct UsageMonitor {
    // Only the stream's own thread id (thread.started) may open the log: a
    // resumed run's preassigned id can name a thread the CLI is no longer
    // writing to, and tailing that file would miss this run's reports.
    stream_session_id: bool,
    // The CLI writes the rollout at thread start, so the open normally
    // succeeds on the first tick. Bound the retries anyway: each one walks
    // the whole `sessions/**` tree, and a run whose home is not the one being
    // written would walk it every tick for the length of the turn.
    tail_attempts: u32,
    usage_tail: Option<codex_usage::UsageTail>,
}

impl UsageMonitor {
    fn tick(&mut self, ctx: &RunContext, state: &mut TurnState) {
        if let Some(tail) = self.usage_tail.as_mut() {
            for usage in tail.poll() {
                ctx.dispatch_event(state, EngineEvent::Usage(usage));
            }
        } else if self.stream_session_id && self.tail_attempts < 20 {
            // The CLI creates the log a moment after the thread
            // id arrives. Attempt every tick rather than backing
            // off: the tail starts at the file's end, so any wait
            // here is a window in which a record lands unread.
            self.tail_attempts += 1;
            self.usage_tail = state
                .native_session_id
                .as_deref()
                .and_then(codex_usage::UsageTail::open);
        }
    }

    fn before_terminal(
        &mut self,
        ctx: &RunContext,
        state: &mut TurnState,
        event: &mut EngineEvent,
    ) {
        // Flush the final rollout records BEFORE done/error. Sending them
        // afterwards made observers adopt the already-finished run again.
        if matches!(event, EngineEvent::Done { .. } | EngineEvent::Error(_))
            && !state.saw_done
            && !state.saw_error
        {
            if let Some(tail) = self.usage_tail.as_mut() {
                for usage in tail.poll() {
                    ctx.dispatch_event(state, EngineEvent::Usage(usage));
                }
                if let EngineEvent::Done {
                    usage: Some(usage), ..
                } = event
                {
                    *usage = tail.with_window(usage);
                }
            }
        }
    }
}

impl Pipe {
    async fn next_input(
        &mut self,
        ctx: &RunContext,
        state: &mut TurnState,
        frame: &mut Frame,
        can_switch: bool,
        child_exited: bool,
    ) -> Input {
        let handoff = !matches!(frame, Frame::Idle);
        let queued = matches!(frame, Frame::Queued(_));
        let frame_ready = queued || matches!(frame, Frame::Staged { .. });
        if matches!(frame, Frame::PiWriting { .. }) {
            tokio::select! {
                line = read_line_capped(&mut self.reader, &mut self.line_buf) => Input::Line(line),
                result = frame.stage_pi() => Input::Stage(result),
            }
        } else if matches!(frame, Frame::PiStaged { .. }) && can_switch {
            tokio::select! {
                biased;
                line = read_line_capped(&mut self.reader, &mut self.line_buf) => Input::Line(line),
                _ = std::future::ready(()) => Input::CommitPi,
            }
        } else if matches!(frame, Frame::Waiting { .. }) && can_switch {
            // An RPC or an automatic callback that was already readable wins.
            // A cancelled partial read also belongs to the old run.
            tokio::select! {
                biased;
                line = read_line_capped(&mut self.reader, &mut self.line_buf) => Input::Line(line),
                guard = frame.acquire() => {
                    if self.line_buf.is_empty() {
                        Input::Acquired(guard)
                    } else {
                        Input::Again
                    }
                }
            }
        } else if queued && can_switch {
            Input::Again
        } else if (handoff || state.followup_rx.is_some()) && !child_exited {
            tokio::select! {
                biased;
                line = read_line_capped(&mut self.reader, &mut self.line_buf) => Input::Line(line),
                request = async { state.followup_rx.as_mut()?.await.ok() }, if !handoff && can_switch => {
                    state.followup_rx = None;
                    if let Some(request) = request {
                        if let Some(request) = begin_followup(ctx, state, request) {
                            frame.begin(request);
                        }
                    }
                    Input::Again
                }
                Some((request, needs_reply)) = async {
                    match frame {
                        Frame::Writing { write, needs_reply } => Some((write.await, *needs_reply)),
                        _ => None,
                    }
                } => {
                    *frame = Frame::Staged { request, needs_reply };
                    Input::Again
                }
                _ = std::future::ready(()), if frame_ready && can_switch => Input::Again,
            }
        } else {
            Input::Line(read_line_capped(&mut self.reader, &mut self.line_buf).await)
        }
    }
}

impl Control {
    async fn read(
        &mut self,
        ctx: &mut RunContext,
        state: &mut TurnState,
        output: &mut Output,
        stderr_reset: Option<&StderrReset>,
    ) -> ReadAction {
        // A pause can abort the model before its correlated RPC returns.
        // Drain that request before closing stdin or publishing a parked turn.
        if self.pi.deferred_settlement
            && !self.pi.goal.pending()
            && !self.pi.writes.pending()
            && !state.saw_error
            && !state.saw_done
        {
            self.pi.deferred_settlement = false;
            let handoff = !matches!(self.frame, Frame::Idle);
            ctx.core.dispatch(state, EngineEvent::AgentSettled, handoff);
        }
        let can_commit =
            state.saw_done || (state.awaiting_followup && state.pending_background_tasks > 0);
        if !self.frame.prepare(ctx, state, can_commit).await {
            return ReadAction::Stop;
        }
        let Self {
            frame,
            declines,
            decisions,
            poll,
            usage,
            pi,
        } = self;
        let goal = &mut pi.goal;
        let handoff = !matches!(frame, Frame::Idle);
        let pi_live = pi.chat && !state.saw_done && !state.saw_error && !output.child_exited;
        if pi.chat {
            let session = if pi_live {
                state.native_session_id.as_deref()
            } else {
                None
            };
            goal.bind(&ctx.core.registry, &ctx.core.run_id, session, &ctx.killed);
        }
        let goal_deadline = goal.deadline();
        let child_exited = output.child_exited;
        let is_codex = ctx.core.engine_id == "codex";
        let queued = matches!(frame, Frame::Queued(_));
        let frame_ready = queued || matches!(frame, Frame::Staged { .. });
        let followup_deadline = state.followup_deadline.filter(|_| !goal.pending());
        // read_line_capped 可在半行处让出执行权，此时仍不能把剩余字节归入新轮。
        if !can_commit && frame.yield_to_callback(&mut pi.writes) {
            return ReadAction::Again;
        }
        let writing = pi.writes.pending() && !frame.pi_partial();
        let can_switch = can_commit
            && output.pipe.line_buf.is_empty()
            && !child_exited
            && !goal.pending()
            && !writing;
        let waiting = matches!(frame, Frame::Waiting { .. });
        let deadline = state.next_permission_deadline();
        let read = tokio::select! {
            // 已经到达的自动续答优先于待投递消息。只在驻留时排序，不影响其他引擎和权限超时。
            action = output.pipe.next_input(ctx, state, frame, can_switch, child_exited) => match action {
                Input::Line(line) => line,
                Input::Acquired(guard) => {
                    frame.start_pi(ctx, state, guard);
                    return ReadAction::Again;
                }
                Input::Stage(result) => {
                    if let Err(error) = result {
                        ctx.dispatch_event(state, EngineEvent::Error(error.into()));
                        return ReadAction::Stop;
                    }
                    return ReadAction::Again;
                }
                Input::CommitPi => {
                    if output.pipe.line_buf.is_empty() {
                        if let Err(error) = frame.commit_pi(ctx, state, &mut pi.writes).await {
                            ctx.dispatch_event(state, EngineEvent::Error(error.into()));
                            return ReadAction::Stop;
                        }
                    }
                    return ReadAction::Again;
                }
                Input::Again => {
                    if !waiting && matches!(frame, Frame::Waiting { .. })
                        && !reset_process_diagnostics(ctx, stderr_reset).await
                    {
                        frame.start_pi(ctx, state, None);
                    }
                    if frame_ready && can_switch && output.pipe.line_buf.is_empty() {
                        frame.commit(ctx, state, stderr_reset, queued).await;
                    }
                    return ReadAction::Again;
                }
            },
            Some(result) = pi.writes.advance(), if writing && !child_exited => {
                if let Err(error) = result {
                    ctx.dispatch_event(state, EngineEvent::Error(error.into()));
                    return ReadAction::Stop;
                }
                return ReadAction::Again;
            }
            Some(control) = goal.recv(), if pi_live && !handoff && !writing => {
                if let Some(prefs) = &ctx.core.followup {
                    goal.control(control, state.awaiting_followup, &prefs.workspace).await;
                }
                return ReadAction::Again;
            }
            Some(()) = async {
                tokio::time::sleep_until(goal_deadline?).await;
                Some(())
            } => {
                if let Outcome::Error(error) = goal.expired() {
                    ctx.dispatch_event(state, EngineEvent::Error(error.into()));
                }
                return ReadAction::Again;
            }
            Some(()) = async {
                tokio::time::sleep_until(followup_deadline?).await;
                Some(())
            } => {
                if pi.chat && !state.awaiting_followup {
                    // Optional goal summary did not start. Settle once.
                    state.followup_deadline = None;
                    ctx.core.dispatch(state, EngineEvent::AgentSettled, handoff);
                    return ReadAction::Again;
                }
                if pi.chat {
                    // No callback evidence: close, never infer task success.
                    ctx.core.registry.close_stdin(&ctx.core.run_id);
                    let registry = Arc::clone(&ctx.core.registry);
                    let run = ctx.core.run_id.clone();
                    tokio::task::spawn_blocking(move || registry.kill(&run));
                } else {
                    ctx.dispatch_event(state, EngineEvent::Error("CCGUI_FOLLOWUP_TIMEOUT".into()));
                }
                return ReadAction::Stop;
            }
            Some(reply) = declines.join_next(), if !declines.is_empty() => {
                match reply {
                    Ok((_, true)) => {}
                    Ok((owner, false)) if owner != ctx.core.run_id => {}
                    _ => {
                        ctx.dispatch_event(state, EngineEvent::Error("CCGUI_FOLLOWUP_REPLY_FAILED".into()));
                        return ReadAction::Stop;
                    }
                }
                return ReadAction::Again;
            }
            Some(decision) = async { decisions.as_mut()?.recv().await }, if !child_exited => {
                let verdict = if decision.allow { Ok(()) } else { Err(ToolDenial::User) };
                let result = ctx.core.resolve_tool_permission(
                    state, &decision.request_id, verdict,
                ).await;
                let _ = decision.reply.send(result);
                return ReadAction::Again;
            }
            Some(request_id) = async {
                let (id, deadline) = deadline?;
                tokio::time::sleep_until(deadline).await;
                Some(id)
            }, if !child_exited => {
                if let Err(error) = ctx.core.resolve_tool_permission(state, &request_id, Err(ToolDenial::Timeout)).await {
                    ctx.dispatch_event(state, EngineEvent::Error(error));
                    return ReadAction::Stop;
                }
                return ReadAction::Again;
            },
            _ = &mut output.exit_rx, if !child_exited => {
                output.child_exited = true;
                pi.writes.close(ctx, state);
                *frame = Frame::Idle;
                state.followup_rx = None;
                settle::sweep_after_exit(ctx);
                return ReadAction::Again;
            }
            _ = poll.tick(), if is_codex && !state.saw_done && !state.saw_error => {
                usage.tick(ctx, state);
                return ReadAction::Again;
            }
            _ = tokio::time::sleep(POST_EXIT_DRAIN), if child_exited => return ReadAction::Stop,
        };
        classify_read(ctx, state, read)
    }
}
fn classify_read(
    ctx: &RunContext,
    state: &mut TurnState,
    read: std::io::Result<LineRead>,
) -> ReadAction {
    match read {
        Ok(LineRead::Line(bytes)) => ReadAction::Line(bytes),
        Ok(LineRead::Eof) => ReadAction::Stop,
        Ok(LineRead::TooLong) => {
            // A line this large is never a real event — the engine is
            // stuck writing garbage. Settle the turn as a terminal
            // error; dispatch also kills the process tree off-thread.
            ctx.dispatch_event(
                state,
                EngineEvent::Error(format!(
                    "{} emitted a line over {} MiB without a newline; run terminated",
                    ctx.core.engine_id,
                    MAX_LINE_BYTES / (1024 * 1024),
                )),
            );
            ReadAction::Stop
        }
        Err(_) => ReadAction::Stop,
    }
}

async fn parse_output(
    ctx: &RunContext,
    state: &mut TurnState,
    line: Vec<u8>,
    pi: &mut PiControl,
    handoff: bool,
    child_exited: bool,
) -> Result<(Vec<EngineEvent>, bool), String> {
    let mut compact_response = false;
    let text = String::from_utf8_lossy(&line);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok((Vec::new(), false));
    }
    state.saw_any_output = true;
    crate::engine::activity::output(&ctx.core.run_id, &ctx.core.engine_id);
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        if ctx.core.engine_id == "pi" && pi_studio::reserved(&value) {
            if child_exited
                || state.saw_done
                || state.saw_error
                || ctx.killed.load(std::sync::atomic::Ordering::SeqCst)
            {
                return Ok((Vec::new(), false));
            }
            // Refuse overload before a Studio mutation, never after replaying it.
            if pi.writes.full() {
                return Err(pi_writes::REPLY_FAILED.into());
            }
            let live = pi.chat
                && !state.awaiting_followup
                && state.pi.as_ref().is_some_and(|pi| pi.started);
            let reply = pi_studio::prepare_response(
                ctx,
                pi.studio.as_mut().filter(|_| live),
                &value,
                state.native_session_id.as_deref(),
            )
            .await;
            if let Some(line) = reply {
                pi.writes
                    .response(ctx, state.native_session_id.clone(), line)?;
            }
            return Ok((Vec::new(), false));
        }
        if pi.chat {
            if value["type"] == "response"
                && value["command"] == "get_state"
                && value["id"] == "ccgui-handoff-state"
            {
                if value["success"] != true
                    || value["data"]["sessionId"].as_str() != state.native_session_id.as_deref()
                {
                    return Err("CCGUI_FOLLOWUP_CHANGED".into());
                }
                return Ok((Vec::new(), false));
            }
            if pi.goal.pending()
                && value["type"] == "response"
                && value["command"] == "get_state"
                && pi
                    .expected_session
                    .as_ref()
                    .is_some_and(|id| value["data"]["sessionId"] != *id)
            {
                pi.goal.eof();
                ctx.dispatch_event(state, EngineEvent::Error("CCGUI_PI_GOAL_STALE".into()));
                return Ok((Vec::new(), false));
            }
            match pi.goal.observe(&value).await {
                Outcome::Pass => {}
                Outcome::Consume => return Ok((Vec::new(), false)),
                Outcome::Settle => {
                    pi.deferred_settlement = false;
                    ctx.core.dispatch(state, EngineEvent::AgentSettled, handoff);
                    return Ok((Vec::new(), false));
                }
                Outcome::Error(error) => {
                    ctx.dispatch_event(state, EngineEvent::Error(error.into()));
                    return Ok((Vec::new(), false));
                }
            }
            if value["type"] == "agent_start" {
                pi.deferred_settlement = false;
            }
            compact_response = value["type"] == "response" && value["command"] == "compact";
            ctx.core.observe_pi(state, &value, handoff);
        }
        if let Some(deadline) = state.followup_deadline.as_mut() {
            if value["type"] == "system" && value["subtype"] == "api_retry" {
                let delay =
                    std::time::Duration::from_millis(value["retry_delay_ms"].as_u64().unwrap_or(0));
                if let Some(next) =
                    (tokio::time::Instant::now() + FOLLOWUP_START_TIMEOUT).checked_add(delay)
                {
                    *deadline = (*deadline).max(next);
                }
            }
        }
    } else {
        // An incomplete private UI frame must never reach diagnostics.
        if ctx.core.engine_id == "pi" && trimmed.contains(pi_studio::MARKER) {
            return Ok((Vec::new(), false));
        }
        // Every engine protocol here is NDJSON: a non-JSON line is
        // off-protocol diagnostics (clap usage errors, shell wrapper
        // complaints, node crashes) that no parse_line would keep.
        ring_push(&ctx.stdout_plain_buf, &format!("{trimmed}\n"));
    }
    let mut events = Vec::new();
    ctx.engine_impl.parse_line(trimmed, &mut events);
    Ok((events, compact_response))
}

async fn settle_permissions(
    ctx: &RunContext,
    state: &mut TurnState,
    child_exited: bool,
    event: &EngineEvent,
) -> bool {
    // A parked Claude turn keeps stdin alive for its background tasks.
    // Finish their pending callbacks before publishing the visible Done.
    if matches!(event, EngineEvent::Done { .. })
        && !child_exited
        && state.pending_background_tasks > 0
        && ctx.core.followup.is_some()
    {
        while let Some(request_id) = state.permission_deadlines.keys().next().cloned() {
            if let Err(error) = ctx
                .core
                .resolve_tool_permission(state, &request_id, Err(ToolDenial::Unshown))
                .await
            {
                ctx.dispatch_event(state, EngineEvent::Error(error));
                return false;
            }
        }
    }
    true
}

fn decline_hidden_question(
    ctx: &RunContext,
    state: &TurnState,
    handoff: bool,
    event: &EngineEvent,
    declines: &mut ReplyTasks,
) -> bool {
    // No interactive card can be answered on a parked or retiring
    // Claude run. Deny before registering it as awaiting user input.
    if ctx.core.engine_id == "claude" && (state.awaiting_followup || handoff) {
        if let EngineEvent::Question { request_id, .. } = event {
            let line = crate::engine::claude::tool_permission_response(
                request_id,
                "AskUserQuestion",
                Err(ToolDenial::Unshown),
            );
            let owner = ctx.core.run_id.clone();
            let write = ctx.core.registry.write_line(&owner, line.to_string());
            declines.spawn(async move {
                let sent = tokio::time::timeout(READER_SETTLE_GRACE, write).await;
                (owner, matches!(sent, Ok(Ok(()))))
            });
            return true;
        }
    }
    false
}

async fn resume_parked(
    output: &mut Output,
    ctx: &mut RunContext,
    state: &mut TurnState,
    parked: ParkedCodeBuddy,
    workspace: Option<&str>,
    stderr_reset: Option<&StderrReset>,
    idle_exit: &mut Option<tokio::sync::watch::Sender<()>>,
) -> bool {
    let (entry, mut resume, exited) = parked;
    *idle_exit = Some(exited);
    let deadline = tokio::time::sleep(crate::engine::codebuddy::IDLE_TIMEOUT);
    tokio::pin!(deadline);
    let next = loop {
        tokio::select! {
            biased;
            _ = &mut deadline => break None,
            _ = &mut output.exit_rx, if !output.child_exited => {
                output.child_exited = true;
                settle::sweep_after_exit(ctx);
                break None;
            }
            // Drain the previous turn before accepting a prompt. A cancelled
            // read can leave a prefix in line_buf even with an empty reader.
            line = read_line_capped(&mut output.pipe.reader, &mut output.pipe.line_buf) => {
                if !matches!(line, Ok(LineRead::Line(_))) {
                    break None;
                }
                // A noisy idle process must not starve an already waiting sender.
                // Dropping the request before writing permits a clean relaunch.
                if !matches!(resume.try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Empty)) {
                    break None;
                }
            }
            next = &mut resume => {
                if !output.pipe.line_buf.is_empty() || !output.pipe.reader.buffer().is_empty() {
                    break None;
                }
                break next.ok();
            }
        }
    };
    if let Some(next) = next {
        if accept_parked(ctx, state, &entry, next, workspace, stderr_reset, idle_exit).await {
            return true;
        }
    }
    if let Some(stdin) = entry.stdin {
        stdin.lock().await.take();
    }
    if !output.child_exited {
        let pid = ctx.pid;
        #[cfg(unix)]
        if pid != 0 {
            kill_process_group(pid);
        }
        #[cfg(windows)]
        if let Some(job) = ctx._tree_guard.take() {
            drop(job);
        } else if pid != 0 {
            let _ = tokio::task::spawn_blocking(move || kill_process_group(pid)).await;
        }
    }
    false
}

async fn accept_parked(
    ctx: &mut RunContext,
    state: &mut TurnState,
    entry: &crate::engine::registry::ChildEntry,
    next: crate::engine::codebuddy::ResumeTurn,
    workspace: Option<&str>,
    stderr_reset: Option<&StderrReset>,
    idle_exit: &mut Option<tokio::sync::watch::Sender<()>>,
) -> bool {
    if next.killed.load(std::sync::atomic::Ordering::SeqCst)
        || !reset_process_diagnostics(ctx, stderr_reset).await
        || next.killed.load(std::sync::atomic::Ordering::SeqCst)
    {
        return false;
    }
    let Some(complete) = write_codebuddy_prompt(entry, next.payload).await else {
        return false;
    };
    if !ctx
        .core
        .registry
        .activate_codebuddy(&next.run_id, &next.session_id, &next.killed, entry)
    {
        return false;
    }
    *idle_exit = None;
    crate::engine::activity::end(&ctx.core.run_id);
    ctx.core.run_id = next.run_id;
    ctx.killed = next.killed;
    ctx.preassigned_session_id = Some(next.session_id);
    ctx.comparison_model = next.comparison_model;
    if let Some(handle) = entry.reader_abort.get() {
        let _ = next.reader_abort.set(handle.clone());
    }
    if let Some(workspace) = workspace {
        crate::mcp::register_run(&ctx.core.run_id, workspace);
    }
    let _ = next.accept.send(());
    *state = begin_process_turn(ctx);
    if complete && !ctx.killed.load(std::sync::atomic::Ordering::SeqCst) {
        return true;
    }
    crate::mcp::mark_run_ended(&ctx.core.run_id);
    false
}

fn open_output(stdout: ChildStdout, ctx: &RunContext) -> Output {
    // codex reports usage into its own session log instead of the stdout
    // stream (the stream only carries it with `turn.completed`), so a long
    // turn would otherwise show nothing until it ended. Poll that log
    // alongside the stream once the thread id is known. `read_line_capped`
    // is what makes the select safe: partial bytes stay in the caller-owned
    // buffer across polls, so a tick landing mid-line consumes and drops
    // nothing, and one runaway line can't grow without bound.
    let reader = BufReader::new(stdout);
    let line_buf = Vec::new();
    // Pipe EOF alone cannot settle a run: a background grandchild that
    // inherited stdout keeps the pipe open after the CLI's death and parked
    // this loop forever — wait()/registry cleanup never ran and the run's
    // slots leaked. Watch the child directly; once it exits, reads are
    // bounded by silence. Sweep owned descendants before draining so a
    // chatty grandchild cannot renew the wait with each new line.
    // The watcher reaps the child early, so the post-loop wait() returns the
    // cached status; kill()/kill_all() signal the process group directly
    // when try_lock finds this waiter holding the child lock.
    let (exit_tx, exit_rx) = tokio::sync::oneshot::channel::<()>();
    {
        let child = Arc::clone(&ctx.child);
        tokio::spawn(async move {
            let mut guard = child.lock().await;
            let _ = guard.wait().await;
            let _ = exit_tx.send(());
        });
    }
    Output {
        pipe: Pipe { reader, line_buf },
        exit_rx,
        child_exited: false,
    }
}

fn open_control(ctx: &RunContext) -> Control {
    let mut poll = tokio::time::interval(std::time::Duration::from_millis(500));
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let decisions = if ctx.core.engine_id == "claude" && ctx.core.sink.is_chat() {
        let (sender, receiver) = tokio::sync::mpsc::channel(8);
        if let Ok(mut senders) = ctx.core.registry.5.lock() {
            senders.insert(ctx.core.run_id.clone(), sender);
        }
        Some(receiver)
    } else {
        None
    };

    Control {
        poll,
        decisions,
        frame: Frame::Idle,
        usage: UsageMonitor::default(),
        pi: PiControl {
            chat: ctx.core.engine_id == "pi" && ctx.core.followup.is_some(),
            goal: GoalRpc::new(None),
            deferred_settlement: false,
            expected_session: None,
            studio: None,
            writes: Default::default(),
        },
        // A decline may have to wait for a partial user frame to release stdin.
        // Keep draining stdout and surface a failed reply to its original owner.
        declines: tokio::task::JoinSet::new(),
    }
}

pub(crate) async fn run_process_reader(
    stdout: ChildStdout,
    mut ctx: RunContext,
    signature: Option<([u8; 32], String)>,
    stderr_reset: Option<StderrReset>,
    slash_catalog: Option<Arc<crate::slash_commands::snapshot::Catalog>>,
    launch_goal: Option<(String, Option<String>)>,
    studio: Option<pi_studio::Bridge>,
    #[cfg(windows)] new_agy_workspace: Option<String>,
) {
    let (signature, workspace) = signature.unzip();
    let mut output = open_output(stdout, &ctx);
    let mut idle_exit = None;
    let mut state = begin_process_turn(&ctx);
    state.slash_catalog = slash_catalog;
    #[cfg(windows)]
    {
        state.new_agy_workspace = new_agy_workspace;
    }
    let mut control = open_control(&ctx);
    if control.pi.chat {
        // The provider bridge retains its original path across run-id handoffs.
        ctx.cleanup_files
            .push(crate::engine::pi_family::served_models_path(
                &ctx.core.run_id,
            ));
        if let Some((cmd, session)) = launch_goal {
            control.pi.expected_session = session;
            control.pi.goal = GoalRpc::new(Some(cmd));
        }
        control.pi.studio = studio;
    }
    'read: loop {
        let read = control
            .read(&mut ctx, &mut state, &mut output, stderr_reset.as_ref())
            .await;
        let line = match read {
            ReadAction::Again => continue,
            ReadAction::Stop => break,
            ReadAction::Line(line) => line,
        };
        let handoff = !matches!(control.frame, Frame::Idle);
        let (events, compact_response) = match parse_output(
            &ctx,
            &mut state,
            line,
            &mut control.pi,
            handoff,
            output.child_exited,
        )
        .await
        {
            Ok(parsed) => parsed,
            Err(error) => {
                ctx.dispatch_event(&mut state, EngineEvent::Error(error));
                break;
            }
        };
        control.usage.stream_session_id |= events
            .iter()
            .any(|event| matches!(event, EngineEvent::SessionId(_)));
        for mut event in events {
            if compact_response && !state.saw_done && !state.saw_error {
                if state.awaiting_followup {
                    continue; // Duplicate response after re-parking.
                }
                if state.pi.as_ref().is_some_and(|pi| pi.started) {
                    // A callback began before compact returned. Its agent_settled
                    // must still own the turn; never close stdin under it.
                    if let EngineEvent::Error(error) = event {
                        ctx.dispatch_event(&mut state, EngineEvent::Warn(error));
                    }
                    continue;
                }
                if state.pending_background_tasks > 0 && state.native_session_id.is_some() {
                    if let EngineEvent::Error(error) = event {
                        // This RPC request failed, not the process. Settle the
                        // UI as failed but retain all pending jobs and controls.
                        state.gen_end();
                        state.awaiting_followup = true;
                        state.followup_deadline = Some(tokio::time::Instant::now() + pi::MAX_IDLE);
                        ctx.core.park_input(&mut state);
                        state.push(
                            &ctx.core.sink,
                            &ctx.core.run_id,
                            "pi",
                            "error",
                            Value::String(error),
                        );
                        continue;
                    }
                }
            }
            if control.pi.chat && matches!(event, EngineEvent::AgentSettled) {
                if state.awaiting_followup
                    || state.pi.as_ref().is_some_and(|pi| pi.manual_compaction)
                {
                    // A duplicate settlement cannot re-park or steal a pending send.
                    continue;
                }
                if control.pi.goal.pending()
                    || (control.pi.writes.pending() && !control.frame.pi_partial())
                {
                    control.pi.deferred_settlement = true;
                    continue;
                }
                if state.pending_background_tasks == 0
                    && state.attempt_error.is_none()
                    && state.pi.as_ref().is_some_and(|pi| pi.expect_summary)
                {
                    state.followup_deadline.get_or_insert_with(|| {
                        tokio::time::Instant::now() + std::time::Duration::from_secs(1)
                    });
                    continue;
                }
            }
            control.usage.before_terminal(&ctx, &mut state, &mut event);
            if !settle_permissions(&ctx, &mut state, output.child_exited, &event).await {
                break 'read;
            }
            control.frame.note_control_request(&event);
            if decline_hidden_question(&ctx, &state, handoff, &event, &mut control.declines) {
                continue;
            }
            let idle = match (&event, signature) {
                (EngineEvent::Done { session_id, .. }, Some(signature))
                    if !output.child_exited
                        && !state.saw_done
                        && !state.saw_error
                        && state.pending_background_tasks == 0 =>
                {
                    session_id
                        .as_ref()
                        .or(state.native_session_id.as_ref())
                        .and_then(|id| park_codebuddy(&ctx, id, signature))
                }
                _ => None,
            };
            ctx.core
                .dispatch(&mut state, event, idle.is_some() || handoff);
            if let Some(parked) = idle {
                if resume_parked(
                    &mut output,
                    &mut ctx,
                    &mut state,
                    parked,
                    workspace.as_deref(),
                    stderr_reset.as_ref(),
                    &mut idle_exit,
                )
                .await
                {
                    continue 'read;
                }
                break 'read;
            }
        }
    }
    // EOF、超时和退出均不能把未提交的帧留在 stdin 上，也不能让调用方等到 wait() 之后。
    drop(control.frame);
    control.pi.writes.close(&ctx, &mut state);
    state.followup_rx = None;
    if let Outcome::Error(error) = control.pi.goal.eof() {
        if !ctx.killed.load(std::sync::atomic::Ordering::SeqCst) {
            ctx.dispatch_event(&mut state, EngineEvent::Error(error.into()));
        }
    }
    drop(control.pi);
    finish_process(
        ctx,
        state,
        control.usage.usage_tail,
        idle_exit,
        output.child_exited,
    )
    .await;
}

#[cfg(test)]
#[path = "process_pi_tests.rs"]
mod pi_tests;

#[cfg(all(test, unix))]
#[path = "process_tests.rs"]
mod tests;
