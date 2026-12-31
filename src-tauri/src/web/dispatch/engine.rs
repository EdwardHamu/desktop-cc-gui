use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendMessageArgs {
    run_id: Option<String>,
    engine: String,
    workspace_path: String,
    session_id: Option<String>,
    prompt: String,
    #[serde(default)]
    prompt_contributions: Vec<crate::engine::PromptContribution>,
    /// ccgui 内置 `/compact`：OMP 走原生 compact RPC 命令。默认值让旧客户端保持可用。
    #[serde(default)]
    native_compact: Option<bool>,
    image_paths: Option<Vec<String>>,
    model: Option<String>,
    effort: Option<String>,
    permission: Option<String>,
    provider_id: Option<String>,
    /// Desktop-only feature; default keeps older web clients compatible.
    #[serde(default)]
    computer_use: Option<bool>,
    /// 记忆工具挂载（memory/mcp.rs）：默认值让旧客户端保持可用。
    #[serde(default)]
    memory_bot: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionIdArgs {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrewarmOmpArgs {
    workspace_path: String,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    permission: Option<String>,
    #[serde(default)]
    provider_id: Option<String>,
    #[serde(default)]
    memory_bot: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunIdsArgs {
    run_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnswerQuestionArgs {
    session_id: String,
    request_id: String,
    /// Question text → chosen label(s); `None` is the user's skip/dismiss.
    #[serde(default)]
    answers: Option<Value>,
}

fn check_remote_send(a: &SendMessageArgs) -> Result<(), String> {
    if a.engine == "pi" && a.prompt.split_whitespace().next() == Some("/goal") {
        return Err(format!("{DESKTOP_ONLY_PREFIX}Pi Goal"));
    }
    Ok(())
}

fn check_remote_question(a: &AnswerQuestionArgs) -> Result<(), String> {
    if super::super::agy_approval(&a.request_id) {
        return Err(format!("{DESKTOP_ONLY_PREFIX}AGY tool approval"));
    }
    Ok(())
}

routes! {
    Engine(app) async;

    // engine
    send_message(a: SendMessageArgs) => {
        check_remote_send(&a)?;
        ser(crate::engine::send_message(
            app.state(),
            a.engine,
            a.workspace_path,
            a.session_id,
            a.prompt,
            a.prompt_contributions,
            a.native_compact,
            a.image_paths,
            a.model,
            a.effort,
            a.permission,
            a.provider_id,
            a.run_id,
            remote_computer_use(a.computer_use),
            a.memory_bot,
        )
        .await)
    },
    close_idle_codebuddy(a: SessionIdArgs) =>
        ser(crate::engine::close_idle_codebuddy(app.state(), a.session_id).await),
    prewarm_omp_session(a: PrewarmOmpArgs) =>
        ser(crate::engine::prewarm_omp_session(
            app.state(),
            a.workspace_path,
            a.session_id,
            a.model,
            a.effort,
            a.permission,
            a.provider_id,
            a.memory_bot,
        )
        .await),
    close_omp_session(a: SessionIdArgs) =>
        ser(crate::engine::close_omp_session(app.state(), a.session_id).await),
    interrupt_session(a: SessionIdArgs) =>
        ser(crate::engine::interrupt_session(app.clone(), app.state(), a.session_id).await),
    // The remote UI runs the same orphan sweep over the runs it observes;
    // without this case every silent run there would stay "running".
    pi_parked_runs => ser(crate::engine::pi_parked_runs(app.state()).await),
    live_runs(a: RunIdsArgs) => ser(crate::engine::live_runs(app.state(), a.run_ids).await),
    // Run-status panel: read-only facts about runs the client already
    // observes (timestamps, tool names, retry reasons), same as desktop.
    run_activity(a: RunIdsArgs) => ser(crate::engine::run_activity(a.run_ids).await),
    // The remote UI renders the same AskUserQuestion card as the desktop
    // (events already reach it); without this case its 提交/忽略 buttons
    // failed with `unknown command: answer_question`.
    answer_question(a: AnswerQuestionArgs) => {
        check_remote_question(&a)?;
        ser(
            crate::engine::answer_question(app.state(), a.session_id, a.request_id, a.answers)
                .await,
        )
    },
    list_engines => ser(crate::engine::list_engines().await),
    list_engine_models(a: EngineArgs) =>
        ser(
            crate::engine::models::list_engine_models(app.state(), a.engine, a.workspace, a.force)
                .await,
        ),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_tool_approval_is_desktop_only_but_forms_are_not() {
        let mut a: AnswerQuestionArgs = parse_args(serde_json::json!({
            "requestId": "agy-acp-perm-1", "sessionId": "run",
            "answers": {"decision":"allow_once"}
        }))
        .unwrap();
        assert!(matches!(check_remote_question(&a), Err(e) if e.starts_with(DESKTOP_ONLY_PREFIX)));
        a.request_id = "agy-acp-form-1".into();
        assert!(check_remote_question(&a).is_ok());
    }

    #[test]
    fn pi_goal_is_desktop_only() {
        let mut a: SendMessageArgs = parse_args(serde_json::json!({
            "engine":"pi", "workspacePath":"demo", "prompt":"  /goal update"
        }))
        .unwrap();
        assert!(matches!(check_remote_send(&a), Err(e) if e.starts_with(DESKTOP_ONLY_PREFIX)));
        a.prompt = "/goals".into();
        assert!(check_remote_send(&a).is_ok());
    }

    #[test]
    fn remote_send_keeps_old_defaults_and_ignores_driver_requests() {
        let mut raw = serde_json::json!({"engine":"omp","workspacePath":"demo","prompt":"中文🧑‍💻"});
        let old: SendMessageArgs = parse_args(raw.clone()).unwrap();
        assert_eq!(old.prompt, "中文🧑‍💻");
        assert_eq!(old.native_compact, None);
        assert!(old.prompt_contributions.is_empty());
        assert_eq!(old.computer_use, None);
        assert_eq!(old.memory_bot, None);
        raw["nativeCompact"] = Value::Bool(true);
        raw["computerUse"] = Value::Bool(true);
        let requested: SendMessageArgs = parse_args(raw).unwrap();
        assert_eq!(requested.native_compact, Some(true));
        assert_eq!(remote_computer_use(requested.computer_use), None);
    }
}
