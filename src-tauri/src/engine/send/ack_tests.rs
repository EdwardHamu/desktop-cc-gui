use super::*;
use crate::plugins::test_support::Scratch;
use serde_json::json;

const NATIVE: &str = "550e8400-e29b-41d4-a716-446655440000";

fn state(scratch: &Scratch) -> crate::AppState {
    struct Sink;
    impl event_sink::Emit for Sink {
        fn emit_json(&self, _: &str, _: &str) {}
    }
    let emitters = event_sink::BroadcastEmit::new(Arc::new(Sink));
    let sink = event_sink::EventSink::new(emitters.clone());
    crate::AppState {
        db: Arc::new(crate::db::Db::open_at(&scratch.path("app.db")).unwrap()),
        terminal_sink: sink.clone(),
        plugin_sink: sink.clone(),
        mission_sink: sink.clone(),
        sink,
        emitters,
        processes: Default::default(),
        terminals: Default::default(),
        web: Default::default(),
        relay: Default::default(),
        dsh_host: Default::default(),
        opencode_server: Default::default(),
        omp_daemon: Default::default(),
        worktree_creations: Default::default(),
    }
}

// Drive the production send and registry handoff, substituting only the reader's
// acceptance of the prompt. No engine is spawned and no user home is needed.
async fn resume(
    state: &crate::AppState,
    engine: &str,
    parked_workspace: &Path,
    req: SendRequest,
) -> Result<SendResult, String> {
    let registry = &state.processes;
    let (token, _) = reserve_chat_run(registry, engine, Some(NATIVE), "old", true, None).unwrap();
    registry
        .activate_launch("old", &token, Some(NATIVE), |entry| {
            entry.pid = next_virtual_pid();
            entry.stdin = Some(Arc::new(TokioMutex::new(None)));
        })
        .unwrap();
    let prefs = registry::FollowupPrefs {
        engine: engine.into(),
        workspace: parked_workspace.into(),
        bin: engine.into(),
        signature: Some([1; 32]),
        provider_id: None,
        studio: None,
    };
    let input = registry.set_awaiting_followup(NATIVE, "old", prefs.clone());
    let parked = registry.awaiting_followup(NATIVE).unwrap();
    let (killed, reader_abort) =
        reserve_chat_run(registry, engine, Some(NATIVE), "new", false, Some("old")).unwrap();
    let run = ChatRun {
        state,
        sink: state.sink.clone(),
        engine: engine.into(),
        run_id: "new".into(),
        killed,
        reader_abort,
    };
    let workspace = req.workspace.to_str().unwrap().to_owned();
    let mut built = BuiltCommand {
        command: Command::new("fixture-never-spawned"),
        stdin_payload: Some(r#"{"type":"prompt"}"#.into()),
        keep_stdin_open: true,
        cleanup_files: vec![],
        mcp_restore: None,
        preassigned_session_id: None,
    };
    let prepared = PreparedSend {
        artifacts: LaunchArtifacts::take(&mut built),
        launch: Launch {
            req,
            built,
            bin: prefs.bin,
            followup_signature: prefs.signature,
            comparison_model: None,
            engine_impl: engine_by_id(engine).unwrap(),
        },
        launch_goal: None,
        studio: None,
        wsl_tp: None,
        child_search_path: Default::default(),
        slash_catalog: None,
    };
    let send = resume_or_dispatch(run, prepared, workspace, Some(parked), None);
    tokio::pin!(send);
    tokio::select! {
        result = &mut send => {
            assert!(result.is_err(), "ACK before the reader accepted the prompt");
            result
        },
        request = input => {
            let request = request.unwrap();
            assert_eq!(request.payload.as_deref(), Some(r#"{"type":"prompt"}"#));
            registry.switch_followup_turn(NATIVE, "old", &token, &request, true).unwrap();
            request.reply.send(Ok(true)).unwrap();
            send.await
        }
    }
}

#[tokio::test]
async fn pi_trust_pins_only_the_launch_selector_not_the_ack() {
    let scratch = Scratch::new();
    let workspace = scratch.path("工作区");
    std::fs::create_dir(&workspace).unwrap();
    let path = workspace.to_str().unwrap();
    let file = scratch.path("续聊 🚀 unrelated.jsonl");
    let header = json!({"type":"session", "id":NATIVE, "cwd":workspace});
    std::fs::write(&file, format!("{header}\n")).unwrap();

    for trusted in [false, true] {
        let case = Scratch::new();
        let state = state(&case);
        let db = &state.db;
        db.0.lock()
            .execute(
                "INSERT INTO workspaces(id,path,name) VALUES('w',?1,'Pi')",
                [path],
            )
            .unwrap();
        db.0.lock()
            .execute(
                "INSERT INTO sessions(engine,session_id,workspace_path,file_path,file_size,file_mtime_ms)
                 VALUES('pi',?1,?2,?3,0,0)",
                [NATIVE, path, file.to_str().unwrap()],
            )
            .unwrap();
        assert_eq!(
            crate::workspace_extensions::save_pi(db, "w", path, trusted).unwrap(),
            trusted
        );
        let mut req = SendRequest {
            workspace: workspace.clone(),
            session_id: Some(NATIVE.into()),
            ..Default::default()
        };
        req.workspace_extensions =
            workspace_extensions_for_launch(db, "pi", &mut req, false).unwrap();
        assert_eq!(req.workspace_extensions, trusted);
        let selector = if trusted {
            file.to_str().unwrap()
        } else {
            NATIVE
        };
        assert_eq!(req.session_id.as_deref(), Some(selector));

        let ack = resume(&state, "pi", &workspace, req).await.unwrap();
        assert_eq!(ack.run_id, "new");
        assert_eq!(state.processes.get(NATIVE).unwrap().run_id, ack.run_id);
        assert_eq!(ack.session_id.as_deref(), Some(NATIVE));
    }
}

#[tokio::test]
async fn only_pi_replaces_the_launch_selector_in_a_parked_ack() {
    let selector = r"E:\sessions\另一个 目录 🚀\unrelated.jsonl";
    for (engine, expected) in [("pi", NATIVE), ("claude", selector)] {
        let scratch = Scratch::new();
        let req = SendRequest {
            workspace: scratch.0.clone(),
            session_id: Some(selector.into()),
            ..Default::default()
        };
        let ack = resume(&state(&scratch), engine, &scratch.0, req)
            .await
            .unwrap();
        assert_eq!(ack.session_id.as_deref(), Some(expected));
    }
}

#[tokio::test]
async fn same_pi_id_in_another_workspace_cannot_claim_the_parked_input() {
    let scratch = Scratch::new();
    let state = state(&scratch);
    let req = SendRequest {
        workspace: scratch.path("other"),
        session_id: Some(NATIVE.into()),
        ..Default::default()
    };
    let result = resume(&state, "pi", &scratch.path("original"), req).await;
    assert_eq!(result.err().as_deref(), Some("CCGUI_PI_FOLLOWUP_SETTINGS"));
    assert_eq!(
        state.processes.awaiting_followup(NATIVE).unwrap().run_id,
        "old"
    );
    assert_eq!(state.processes.get(NATIVE).unwrap().run_id, "old");
}

#[tokio::test]
async fn new_pi_turn_registers_the_native_id_from_get_state() {
    let scratch = Scratch::new();
    let state = state(&scratch);
    let (killed, reader_abort) =
        reserve_chat_run(&state.processes, "pi", None, "new", true, None).unwrap();
    let run = ChatRun {
        state: &state,
        sink: state.sink.clone(),
        engine: "pi".into(),
        run_id: "new".into(),
        killed,
        reader_abort,
    };
    assert!(state.processes.get(NATIVE).is_none());
    let mut turn = TurnState::new(None);
    let mut events = Vec::new();
    let response = json!({
        "id":"ccgui-state", "type":"response", "command":"get_state",
        "success":true, "data":{"sessionId":NATIVE}
    });
    pi_family::pi().parse_line(&response.to_string(), &mut events);
    let core = run.core(None);
    for event in events {
        core.dispatch_event(&mut turn, event);
    }
    assert_eq!(turn.native_session_id.as_deref(), Some(NATIVE));
    assert_eq!(state.processes.get(NATIVE).unwrap().run_id, "new");
}
