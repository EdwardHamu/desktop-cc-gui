use super::*;

fn pi_spawn() -> Value {
    serde_json::json!({
        "type":"tool_execution_end", "toolName":"subagent_spawn", "toolCallId":"call-1",
        "isError":false, "result":{"details":{"jobId":"job-1","state":"queued"}}
    })
}

#[tokio::test]
async fn pi_rpc_parks_until_callback_and_ignores_duplicate_settlement() {
    use serde_json::json;
    let events = replay_engine_output(
        "pi",
        Box::new(pi_family::pi()),
        &[
            json!({"type":"agent_start"}),
            pi_spawn(),
            json!({"type":"agent_settled"}),
            json!({"type":"agent_settled"}),
            json!({"type":"agent_start"}),
            json!({"type":"message_end","message":{
                "role":"custom","customType":"pi-subagents-completion",
                "details":{"jobId":"job-1","state":"completed","timedOut":false}
            }}),
            json!({"type":"agent_settled"}),
        ],
    )
    .await;
    let turns: Vec<_> = events
        .iter()
        .filter_map(|e| match e["kind"].as_str()? {
            "done" if e["data"]["awaitingFollowup"] == true => Some("park"),
            "turn_resumed" => Some("resume"),
            "done" => Some("done"),
            "error" => Some("error"),
            "pi_runtime" if e["data"]["closed"] == true => Some("closed"),
            "pi_runtime" if e["data"]["jobs"][0]["state"] == "completed" => Some("job"),
            _ => None,
        })
        .collect();
    assert_eq!(
        turns,
        ["park", "resume", "job", "done", "closed"],
        "{events:?}"
    );
    for (i, event) in events.iter().enumerate() {
        assert_eq!(event["seq"], i + 1);
    }
}

#[tokio::test]
async fn pi_rpc_compact_failure_preserves_the_job_and_allows_its_callback() {
    use serde_json::json;
    for success in [true, false] {
        let response = json!({
            "type":"response", "command":"compact", "success":success, "error":"too short"
        });
        let events = replay_engine_output(
            "pi",
            Box::new(pi_family::pi()),
            &[
                json!({"type":"response","command":"get_state","success":true,"data":{
                    "autoCompactionEnabled":true, "model":{"provider":"p","id":"a/b",
                    "contextWindow":131072, "headers":{"private":"withheld"}}
                }}),
                pi_spawn(),
                json!({"type":"compaction_start","reason":"manual"}),
                json!({"type":"compaction_end","reason":"manual"}),
                json!({"type":"agent_settled"}),
                response.clone(),
                response,
                json!({"type":"agent_start"}),
                json!({"type":"message_end","message":{
                    "role":"custom","customType":"pi-subagents-completion",
                    "details":{"jobId":"job-1","state":"completed"}
                }}),
                json!({"type":"agent_settled"}),
            ],
        )
        .await;
        let context = events
            .iter()
            .find(|e| e["data"]["context"].is_object())
            .unwrap();
        assert_eq!(
            context["data"]["context"],
            json!({
                "model":"p/a/b","window":131072,"autoCompactionEnabled":true
            })
        );
        let turns: Vec<_> = events
            .iter()
            .filter_map(|e| match e["kind"].as_str()? {
                "done" if e["data"]["awaitingFollowup"] == true => Some("park"),
                "error" if e["awaitingFollowup"] == true => Some("failed"),
                "compaction" if e["data"]["active"] == true => Some("start"),
                "compaction" => Some("end"),
                "done" => Some("done"),
                "turn_resumed" => Some("resume"),
                "error" => Some("error"),
                _ => None,
            })
            .collect();
        let result = if success { "park" } else { "failed" };
        assert_eq!(
            turns,
            ["start", "end", result, "resume", "done"],
            "{events:?}"
        );
    }
}

#[tokio::test]
async fn pi_rpc_eof_without_callback_invalidates_the_job_without_fake_completion() {
    let events = replay_engine_output(
        "pi",
        Box::new(pi_family::pi()),
        &[pi_spawn(), serde_json::json!({"type":"agent_settled"})],
    )
    .await;
    assert_eq!(events.last().unwrap()["data"]["closed"], true);
    assert_eq!(events.iter().filter(|e| e["kind"] == "done").count(), 1);
    assert!(events.iter().any(|e| e["data"]["awaitingFollowup"] == true));
    assert!(!events
        .iter()
        .any(|e| e["data"]["jobs"][0]["state"] == "completed"));
}

#[tokio::test]
async fn pi_rpc_goal_summary_can_start_after_agent_settled() {
    use serde_json::json;
    let events = replay_engine_output(
        "pi",
        Box::new(pi_family::pi()),
        &[
            json!({"type":"agent_start"}),
            json!({"type":"tool_execution_end","toolName":"goal_complete","isError":false}),
            json!({"type":"agent_settled"}),
            json!({"type":"agent_start"}),
            json!({"type":"tool_execution_start","toolName":"read","toolCallId":"summary"}),
            json!({"type":"agent_settled"}),
        ],
    )
    .await;
    let kinds: Vec<_> = events.iter().map(|e| e["kind"].as_str().unwrap()).collect();
    // The goal result is a tool-row patch. The summary must follow that
    // patch, with no intervening done and no duplicate settlement.
    assert_eq!(kinds, ["message", "message", "done"], "{events:?}");
    assert_eq!(events[0]["data"]["patch"], true);
    assert_eq!(events[0]["data"]["text"], "goal_complete");
    assert_eq!(events[1]["data"]["toolCallId"], "summary");
}

#[tokio::test]
async fn pi_rpc_handoff_preserves_jobs_and_changes_the_interrupt_owner() {
    let (mut ctx, mut state) = parked_claude().await;
    ctx.core.engine_id = "pi".into();
    ctx.core.followup.as_mut().unwrap().engine = "pi".into();
    ctx.core.observe_pi(&mut state, &pi_spawn(), false);
    let settle = |ctx: &RunContext, state: &mut TurnState| {
        ctx.core.dispatch_event(state, EngineEvent::AgentSettled);
    };
    settle(&ctx, &mut state);
    let registry = Arc::clone(&ctx.core.registry);
    assert_eq!(registry.pi_parked_runs()["session"], "old");
    let payload = serde_json::json!({"type":"prompt","message":"next"}).to_string();
    assert!(submit_parked(&mut ctx, &mut state, Some(payload))
        .await
        .unwrap());
    assert!(registry.get("old").is_none());
    assert!(registry.pi_parked_runs().is_empty());
    assert_eq!(registry.get("new").unwrap().pid, ctx.pid);
    settle(&ctx, &mut state);
    assert_eq!(registry.pi_parked_runs()["session"], "new");
    assert!(registry.live_run_ids(&["new".into()]).is_empty());
    drop(ctx);
    assert!(registry.pi_parked_runs().is_empty());
    assert!(registry.get("new").is_none());
}

async fn parked_claude() -> (RunContext, TurnState) {
    let registry = Arc::new(ProcessRegistry::default());
    let mut child = tokio::process::Command::new(if cfg!(windows) { "sort" } else { "cat" })
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let pid = child.id().unwrap();
    let mut entry = ChildEntry {
        child: None,
        pid,
        run_id: "old".into(),
        killed: Arc::default(),
        reader_abort: Arc::default(),
        stdin: Some(Arc::new(TokioMutex::new(child.stdin.take()))),
        questions: Arc::default(),
        plans: Arc::default(),
    };
    let killed = Arc::clone(&entry.killed);
    registry.insert("old".into(), entry.clone());
    registry.rekey("old", "session".into());
    entry.run_id = "new".into();
    entry.killed = Arc::default();
    entry.pid = 0;
    entry.stdin = None;
    registry.insert("new".into(), entry);
    let ctx = RunContext {
        core: TurnCore {
            sink: event_sink::EventSink::new(Arc::new(CollectingEmitter::default())),
            registry,
            engine_id: "claude".into(),
            run_id: "old".into(),
            db: None,
            followup: Some(test_followup_prefs()),
        },
        engine_impl: Box::new(claude::ClaudeEngine::new()),
        pid,
        preassigned_session_id: Some("session".into()),
        initial_model: None,
        comparison_model: None,
        initial_effort: None,
        child: Arc::new(TokioMutex::new(child)),
        killed,
        cleanup_files: Vec::new(),
        mcp_restore: None,
        stderr_buf: Arc::default(),
        stdout_plain_buf: Arc::default(),
        #[cfg(windows)]
        _tree_guard: None,
    };
    let mut state = TurnState::new(Some("session".into()));
    ctx.core
        .dispatch_event(&mut state, EngineEvent::BackgroundTasks { pending: 1 });
    ctx.core.dispatch_event(
        &mut state,
        EngineEvent::Done {
            session_id: None,
            usage: None,
        },
    );
    (ctx, state)
}

#[tokio::test]
async fn pi_followup_does_not_lock_out_studio_before_the_reader_claims_it() {
    let (mut ctx, mut state) = parked_claude().await;
    ctx.core.engine_id = "pi".into();
    ctx.core.followup.as_mut().unwrap().engine = "pi".into();
    ctx.core.observe_pi(&mut state, &pi_spawn(), false);
    ctx.core
        .dispatch_event(&mut state, EngineEvent::AgentSettled);
    let registry = &ctx.core.registry;
    let parked = registry.awaiting_followup("session").unwrap();
    let send = deliver_to_idle_followup(registry, &parked, "new", Some("{}".into()));
    tokio::pin!(send);
    tokio::select! {
        biased;
        result = &mut send => panic!("premature delivery: {result:?}"),
        _ = std::future::ready(()) => {}
    }
    let stdin = registry.get("old").unwrap().stdin.unwrap();
    assert!(stdin.try_lock().is_ok(), "reader cannot reply to Studio");
    ctx.core.observe_pi(
        &mut state,
        &serde_json::json!({"type":"agent_start"}),
        false,
    );
    assert_eq!(send.await.unwrap_err(), "CCGUI_FOLLOWUP_CHANGED");
    assert_eq!(registry.get("session").unwrap().run_id, "old");
}

async fn submit_parked(
    ctx: &mut RunContext,
    state: &mut TurnState,
    payload: Option<String>,
) -> Result<bool, String> {
    let registry = Arc::clone(&ctx.core.registry);
    let parked = registry.awaiting_followup("session").unwrap();
    let send = deliver_to_idle_followup(&registry, &parked, "new", payload);
    let accept = async {
        let request = state.followup_rx.take().unwrap().await.unwrap();
        if ctx.core.engine_id == "pi" {
            reader::submit_pi_for_test(ctx, state, request).await;
            return;
        }
        let mut request = reader::stage_claude_frame(request).await;
        let result = reader::accept_followup(ctx, state, &mut request, false).await;
        request.reply.send(result).unwrap();
    };
    tokio::join!(send, accept).0
}

#[tokio::test]
async fn send_during_idle_followup_is_written_to_the_live_process() {
    use tokio::io::AsyncReadExt;
    let (mut ctx, mut state) = parked_claude().await;
    let payload = r#"{"type":"user"}"#;
    assert!(submit_parked(&mut ctx, &mut state, Some(payload.into()))
        .await
        .unwrap());
    assert_eq!(ctx.core.run_id, "new");
    assert!(!ctx.core.registry.is_awaiting_followup("old"));
    assert!(!ctx.core.registry.kill("old"));
    assert_eq!(ctx.core.registry.get("session").unwrap().run_id, "new");
    ctx.core.registry.close_stdin("new");
    let mut echoed = String::new();
    let mut stdout = ctx.child.lock().await.stdout.take().unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(20),
        stdout.read_to_string(&mut echoed),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(echoed.trim(), payload);
}

#[tokio::test]
async fn send_with_drifted_settings_kills_the_idle_process_and_falls_back() {
    let (mut ctx, mut state) = parked_claude().await;
    let mut prefs = test_followup_prefs();
    prefs.signature = Some([1; 32]);
    assert!(!ctx.core.followup.as_ref().unwrap().can_reuse(&prefs));
    assert!(!submit_parked(&mut ctx, &mut state, None).await.unwrap());
    assert!(ctx.killed.load(std::sync::atomic::Ordering::SeqCst));
}

#[test]
fn different_resolved_claude_program_requires_restart() {
    let original = test_followup_prefs();
    let mut next = original.clone();
    next.bin = "/opt/other/claude".into();
    assert!(!original.can_reuse(&next));
}

#[test]
fn plain_send_never_reuses_a_parked_computer_use_process() {
    let mut prefs = test_followup_prefs();
    prefs.signature = None;
    assert!(!prefs.can_reuse(&test_followup_prefs()));
    assert!(!prefs.can_reuse(&prefs));
}

#[tokio::test]
async fn send_without_a_writable_idle_process_falls_back_to_launch() {
    let (mut ctx, mut state) = parked_claude().await;
    let registry = Arc::clone(&ctx.core.registry);
    assert!(registry.awaiting_followup("missing").is_none());
    registry
        .get("old")
        .unwrap()
        .stdin
        .unwrap()
        .lock()
        .await
        .take();
    assert!(!submit_parked(&mut ctx, &mut state, Some("{}".into()))
        .await
        .unwrap());
    assert!(registry.awaiting_followup("session").is_none());
    assert!(ctx.killed.load(std::sync::atomic::Ordering::SeqCst));
    assert!(!registry
        .get("new")
        .unwrap()
        .killed
        .load(std::sync::atomic::Ordering::SeqCst));
}

#[tokio::test]
async fn delayed_stdin_does_not_write_after_automatic_resume_or_repark() {
    for repark in [false, true] {
        let (ctx, mut state) = parked_claude().await;
        let registry = &ctx.core.registry;
        let parked = registry.awaiting_followup("session").unwrap();
        let lock = registry
            .get("old")
            .unwrap()
            .stdin
            .unwrap()
            .lock_owned()
            .await;
        let send = deliver_to_idle_followup(registry, &parked, "new", Some("stale".into()));
        tokio::pin!(send);
        tokio::select! {
            biased;
            result = &mut send => panic!("should wait for stdin: {result:?}"),
            _ = tokio::task::yield_now() => {}
        }
        ctx.core
            .dispatch_event(&mut state, EngineEvent::Delta("auto".into()));
        if repark {
            ctx.core.dispatch_event(
                &mut state,
                EngineEvent::Done {
                    session_id: None,
                    usage: None,
                },
            );
        }
        drop(lock);
        assert_eq!(send.await.unwrap_err(), "CCGUI_FOLLOWUP_CHANGED");
        assert_eq!(registry.is_awaiting_followup("old"), repark);
        assert_eq!(registry.get("session").unwrap().run_id, "old");
    }
}

#[tokio::test]
async fn stopped_request_never_falls_back_after_a_broken_pipe() {
    let (mut ctx, mut state) = parked_claude().await;
    ctx.core
        .registry
        .get("old")
        .unwrap()
        .stdin
        .unwrap()
        .lock()
        .await
        .take();
    assert!(ctx.core.registry.kill("new"));
    assert!(
        submit_parked(&mut ctx, &mut state, Some("cancelled".into()))
            .await
            .is_err()
    );
}
