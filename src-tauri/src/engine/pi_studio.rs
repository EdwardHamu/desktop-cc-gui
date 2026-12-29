//! Private Pi RPC subprotocol. Only the desktop chat launch can create a
//! bridge. Never forward its input placeholder to question cards or logs.
use super::{pi_goal::same_path, reader::RunContext, SendRequest};
use crate::db::Db;
use crate::plugin_studio::{local, registration};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::Emitter;

const TOKEN: &str = "CCGUI_STUDIO_TOKEN";
const UNAVAILABLE: &str = "Workspace apps unavailable for this session";

pub(super) fn desktop_chat(label: &str, engine: &str, interactive: Option<bool>) -> bool {
    label == "main" && engine == "pi" && interactive == Some(true)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Binding {
    id: String,
    path: String,
    root: PathBuf,
}

impl Binding {
    fn capture(db: &Db, path: &str) -> Option<Self> {
        if !local(path) {
            return None;
        }
        // Pin the registration, not just its path. Do not probe a remote
        // directory, even when incomplete WSL settings prevented SSH setup.
        let id = registration(&db.read(), path).ok()?;
        let root = dunce::canonicalize(path).ok()?;
        if !root.to_str().is_some_and(local) || !root.is_dir() {
            return None;
        }
        Some(Self {
            id,
            path: path.into(),
            root,
        })
    }

    fn matches(&self, cwd: &Path) -> bool {
        same_path(&self.root, cwd) || same_path(Path::new(&self.path), cwd)
    }
}

pub(crate) struct Bridge {
    pub(super) binding: Binding,
    auth: Auth,
    retries: DraftRetries,
    app: tauri::AppHandle,
}

// Deliberately not Debug or serialized. One fresh secret per child; the
// monotone counter survives handoffs to the same desktop chat process.
struct Auth {
    token: String,
    sequence: u64,
}

// This state belongs to the single sequential reader, not to the model's
// request. A parked Pi process can serve a new run in the same session.
#[derive(Default)]
struct DraftRetries {
    run: String,
    session: String,
    failures: u8,
}

const MAX_RETRIES: u8 = 3;
const RETRY_LIMIT: &str = "Draft repair limit reached. Stop and ask the user before a new run.";

impl DraftRetries {
    fn check(&mut self, run: &str, session: &str) -> Result<(), String> {
        if self.run != run || self.session != session {
            self.run = run.into();
            self.session = session.into();
            self.failures = 0;
        }
        if self.failures > MAX_RETRIES {
            return Err(RETRY_LIMIT.into());
        }
        Ok(())
    }

    fn record(&mut self, result: Result<Value, String>) -> Result<Value, String> {
        match result {
            Ok(data) => {
                self.failures = 0;
                Ok(data)
            }
            Err(error) => {
                self.failures += 1;
                if self.failures > MAX_RETRIES {
                    Err(format!("{error}. {RETRY_LIMIT}"))
                } else {
                    Err(error)
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
enum Tool {
    #[default]
    #[serde(rename = "ccgui_apps")]
    Apps,
    #[serde(rename = "ccgui_studio")]
    Studio,
    #[serde(rename = "ccgui_web")]
    Web,
    #[serde(rename = "ccgui_studio_context")]
    Context,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Packet {
    // Missing on the original ccgui_apps wire format. Never infer the tool
    // from an action: catalog has different permissions in each protocol.
    #[serde(default)]
    tool: Tool,
    token: String,
    sequence: u64,
    session_id: String,
    cwd: PathBuf,
    request: Value,
}

impl Auth {
    fn fresh() -> Self {
        Self {
            token: uuid::Uuid::new_v4().to_string(),
            sequence: 0,
        }
    }

    fn accept(
        &mut self,
        body: &str,
        session: Option<&str>,
        binding: &Binding,
    ) -> Option<(Tool, Value)> {
        let packet: Packet = serde_json::from_str(body).ok()?;
        if self.token != packet.token
            || packet.sequence <= self.sequence
            || Some(packet.session_id.as_str()) != session
            || !binding.matches(&packet.cwd)
        {
            return None;
        }
        self.sequence = packet.sequence;
        // Only explicit Pi tools and a private read-only inventory, never desktop commands. The
        // corresponding backend rechecks permissions and revisions in its DB.
        match (packet.tool, packet.request["action"].as_str()?) {
            (Tool::Context, "inventory") if packet.request == json!({"action":"inventory"}) => {
                Some((Tool::Context, packet.request))
            }
            (Tool::Web, "catalog" | "context") if packet.request.as_object()?.len() == 1 => {
                Some((Tool::Web, packet.request))
            }
            (
                Tool::Web,
                "state" | "patch" | "receipt" | "errors" | "history" | "read" | "diff" | "create"
                | "edit" | "rollback" | "publish",
            ) if !packet.request["grantId"].as_str()?.trim().is_empty() => {
                Some((Tool::Web, packet.request))
            }
            (Tool::Apps, "catalog" | "list" | "add")
            | (
                Tool::Studio,
                "catalog" | "inspect" | "logs" | "history" | "verify" | "open" | "create"
                | "update" | "validate" | "preview" | "test" | "diff" | "publish" | "rollback"
                | "disable" | "enable" | "uninstall",
            ) => Some((packet.tool, packet.request)),
            _ => None,
        }
    }
}

fn studio_result(action: &str, mut data: Value) -> Result<Value, String> {
    if matches!(action, "catalog" | "inspect" | "logs" | "history") {
        return Ok(json!({ "studio": 1, "action": action, "data": data }));
    }
    // Keep receipt fields (including diff.current and pending proposalId)
    // at the top level, without copying any model-supplied request fields.
    let receipt = data.as_object_mut().ok_or(UNAVAILABLE)?;
    receipt.insert("studio".into(), json!(1));
    Ok(data)
}

impl Bridge {
    pub(super) fn prepare(
        app: tauri::AppHandle,
        db: &Db,
        path: &str,
        req: &SendRequest,
        wsl: bool,
    ) -> Option<Self> {
        if wsl || req.no_tools || req.allowed_tools.is_some() {
            return None;
        }
        let binding = Binding::capture(db, path)?;
        if !binding.matches(&req.workspace) {
            return None;
        }
        Some(Self {
            binding,
            auth: Auth::fresh(),
            retries: DraftRetries::default(),
            app,
        })
    }

    async fn request(
        &mut self,
        ctx: &RunContext,
        body: &str,
        session: Option<&str>,
    ) -> Result<Value, String> {
        let (tool, request) = self
            .auth
            .accept(body, session, &self.binding)
            .ok_or(UNAVAILABLE)?;
        // Use the reader's authenticated native Pi session, never a model argument.
        let session_id = session
            .filter(|id| !id.is_empty())
            .ok_or(UNAVAILABLE)?
            .to_owned();
        let action = request["action"].as_str().ok_or(UNAVAILABLE)?.to_owned();
        let draft = tool == Tool::Studio && matches!(action.as_str(), "create" | "update");
        if draft {
            self.retries.check(&ctx.core.run_id, &session_id)?;
        }
        let db = ctx.core.db.clone().ok_or(UNAVAILABLE)?;
        let binding = self.binding.clone();
        let run_id = ctx.core.run_id.clone();
        let app = self.app.clone();
        let killed = Arc::clone(&ctx.killed);
        let result = tokio::task::spawn_blocking(move || {
            if Binding::capture(&db, &binding.path).as_ref() != Some(&binding)
                || killed.load(Ordering::SeqCst)
            {
                return Err(UNAVAILABLE.into());
            }
            let (data, changed) = match tool {
                Tool::Context => {
                    // The first turn may only ask a clarification. Pin the
                    // authenticated session before the next turn changes run ID.
                    crate::plugin_studio::attach_author_session(
                        &db,
                        &binding.id,
                        &run_id,
                        &session_id,
                    )?;
                    (
                        crate::plugin_studio::studio_inventory(&db, &binding.path, &binding.id)?,
                        false,
                    )
                }
                Tool::Apps => (
                    crate::plugin_studio::agent_request(&db, &binding.path, &binding.id, request)?,
                    action == "add",
                ),
                Tool::Web => (
                    crate::plugin_studio::web_agent_request(
                        &db,
                        &binding.path,
                        &binding.id,
                        &session_id,
                        &run_id,
                        request,
                    )?,
                    matches!(
                        action.as_str(),
                        "patch" | "create" | "edit" | "rollback" | "publish"
                    ),
                ),
                Tool::Studio => {
                    let data = crate::plugin_studio::developer_request(
                        &db,
                        &binding.path,
                        &binding.id,
                        request,
                    )?;
                    let changed = draft
                        || matches!(
                            action.as_str(),
                            "publish" | "rollback" | "disable" | "enable" | "uninstall"
                        );
                    (studio_result(&action, data)?, changed)
                }
            };
            // Announce both pending proposals and committed changes, even
            // if interrupted. An emit failure must not invite duplicate writes.
            if changed && app.emit("ccgui-studio-changed", ()).is_err() {
                eprintln!("[studio] could not announce Pi workspace change");
            }
            Ok(data)
        })
        .await
        .map_err(|_| "Workspace app request failed")?;
        if draft {
            self.retries.record(result)
        } else {
            result
        }
    }
}

pub(super) fn configure(command: &mut tokio::process::Command, bridge: Option<&Bridge>) {
    // Applied after provider/login environment hydration, not to the
    // prompt, argv, generated extension file or reusable launch signature.
    if let Some(bridge) = bridge {
        command.env(TOKEN, &bridge.auth.token);
    } else {
        command.env_remove(TOKEN);
    }
}

pub(super) const MARKER: &str = "ccgui:apps:v1";

pub(super) fn reserved(frame: &Value) -> bool {
    frame["type"] == "extension_ui_request"
        && frame["method"] == "input"
        && frame["title"] == MARKER
}

pub(super) async fn respond(
    ctx: &RunContext,
    bridge: Option<&mut Bridge>,
    frame: &Value,
    session: Option<&str>,
) -> Result<(), String> {
    let Some(id) = frame["id"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let result = match (bridge, frame["placeholder"].as_str()) {
        (Some(bridge), Some(body)) => bridge.request(ctx, body, session).await,
        _ => Err(UNAVAILABLE.into()),
    };
    let value = match result {
        Ok(data) => json!({ "data": data }),
        Err(error) => json!({ "error": error }),
    };
    let line = json!({
        "type": "extension_ui_response", "id": id, "value": value.to_string()
    });
    let write = ctx
        .core
        .registry
        .write_line(&ctx.core.run_id, line.to_string());
    tokio::time::timeout(std::time::Duration::from_secs(10), write)
        .await
        .map_err(|_| "Timed out replying to Pi workspace tool")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::registry::FollowupPrefs;

    #[test]
    fn only_explicit_main_chat_can_opt_in() {
        assert!(desktop_chat("main", "pi", Some(true)));
        assert!(!desktop_chat("main", "pi", None));
        assert!(!desktop_chat("main", "pi", Some(false)));
        assert!(!desktop_chat("plugin", "pi", Some(true)));
        for engine in ["omp", "claude", "codex", "unknown"] {
            assert!(!desktop_chat("main", engine, Some(true)));
        }
    }

    #[test]
    fn studio_does_not_grant_access_across_workspace_replacement_or_process_reuse() {
        let scratch = crate::plugins::test_support::Scratch::new();
        let db = Db::open_at(&scratch.path("app.db")).unwrap();
        let dir = scratch.path("project");
        std::fs::create_dir(&dir).unwrap();
        let path = dir.to_str().unwrap();
        assert!(Binding::capture(&db, path).is_none());
        db.0.lock()
            .execute(
                "INSERT INTO workspaces(id,path,name,meta) VALUES ('a',?1,'a',?2)",
                [path, r#"{"wsl":{"distro":"Ubuntu"}}"#],
            )
            .unwrap();
        assert!(Binding::capture(&db, path).is_none());
        assert!(!local("//wsl.localhost/Ubuntu/project"));
        assert!(!local(r"\\?\UNC\wsl$\Ubuntu\project"));
        db.0.lock()
            .execute("UPDATE workspaces SET meta='{}'", [])
            .unwrap();
        let binding = Binding::capture(&db, path).unwrap();
        let prefs = |studio| FollowupPrefs {
            engine: "pi".into(),
            workspace: dir.clone(),
            bin: "pi".into(),
            signature: Some([1; 32]),
            provider_id: None,
            studio,
        };
        let desktop = prefs(Some(binding.clone()));
        assert!(desktop.can_reuse(&prefs(Binding::capture(&db, path))));
        assert!(!desktop.can_reuse(&prefs(None)));
        assert!(!prefs(None).can_reuse(&desktop));
        db.0.lock()
            .execute("UPDATE workspaces SET id='b'", [])
            .unwrap();
        let changed = Binding::capture(&db, path).unwrap();
        assert_ne!(binding, changed);
        assert!(!desktop.can_reuse(&prefs(Some(changed))));
    }

    #[test]
    fn pi_packet_requires_current_secret_session_workspace_and_fresh_sequence() {
        let mut auth = Auth::fresh();
        let binding = Binding {
            path: "project".into(),
            root: "root".into(),
            id: "ws".into(),
        };
        let request = json!({"action":"add","id":"notes","revision":"r1","values":{"text":"🪴"}});
        let packet = json!({
            "token":auth.token, "sequence":1, "sessionId":"sid", "cwd":"project", "request": request
        });
        let session = Some("sid");
        let raw = packet.to_string();
        assert!(Auth::fresh().accept(&raw, session, &binding).is_none());
        assert!(auth.accept(&raw, None, &binding).is_none());
        assert!(auth.accept(&raw, Some("other"), &binding).is_none());
        for (field, value) in [
            ("token", json!("spoofed")),
            ("cwd", json!("other")),
            ("workspacePath", json!("other")),
            ("sequence", json!(0)),
        ] {
            let mut bad = packet.clone();
            bad[field] = value;
            assert!(auth.accept(&bad.to_string(), session, &binding).is_none());
        }
        assert_eq!(
            auth.accept(&raw, session, &binding),
            Some((Tool::Apps, request))
        );
        assert!(auth.accept(&raw, session, &binding).is_none());
        for (i, action) in [
            "catalog", "list", "remove", "apply", "enable", "rollback", "invoke",
        ]
        .into_iter()
        .enumerate()
        {
            let mut next = packet.clone();
            next["sequence"] = json!(i + 2);
            next["request"]["action"] = json!(action);
            assert_eq!(
                auth.accept(&next.to_string(), session, &binding).is_some(),
                matches!(action, "catalog" | "list")
            );
        }
    }

    #[test]
    fn studio_requires_authenticated_explicit_route_and_never_accepts_desktop_or_data_actions() {
        let mut auth = Auth::fresh();
        let binding = Binding {
            path: "project".into(),
            root: "root".into(),
            id: "ws".into(),
        };
        let mut packet = json!({
            "token":auth.token, "sequence":1, "sessionId":"sid", "cwd":"project",
            "tool":"ccgui_studio", "request":{"action":"catalog"}
        });
        let session = Some("sid");
        let raw = packet.to_string();
        assert!(Auth::fresh().accept(&raw, session, &binding).is_none());
        assert!(auth.accept(&raw, Some("other"), &binding).is_none());
        for (key, value) in [
            ("cwd", json!("other")),
            ("tool", json!("desktop")),
            ("tool", Value::Null),
            ("runId", json!("spoofed")),
        ] {
            let mut bad = packet.clone();
            bad[key] = value;
            assert!(auth.accept(&bad.to_string(), session, &binding).is_none());
        }
        assert_eq!(
            auth.accept(&raw, session, &binding),
            Some((Tool::Studio, json!({"action":"catalog"})))
        );
        // Both tools share a single replay counter.
        let mut replay = packet.clone();
        replay.as_object_mut().unwrap().remove("tool");
        assert!(auth
            .accept(&replay.to_string(), session, &binding)
            .is_none());
        for action in [
            "inspect",
            "logs",
            "history",
            "verify",
            "open",
            "create",
            "update",
            "validate",
            "preview",
            "test",
            "diff",
            "publish",
            "rollback",
            "disable",
            "enable",
            "uninstall",
        ] {
            packet["sequence"] = json!(auth.sequence + 1);
            packet["request"]["action"] = json!(action);
            assert_eq!(
                auth.accept(&packet.to_string(), session, &binding),
                Some((Tool::Studio, packet["request"].clone()))
            );
        }
        for action in [
            "list",
            "add",
            "remove",
            "development",
            "policy",
            "approve",
            "reject",
            "restore",
            "discard",
            "apply",
            "invoke",
        ] {
            packet["sequence"] = json!(auth.sequence + 1);
            packet["request"]["action"] = json!(action);
            assert!(auth
                .accept(&packet.to_string(), session, &binding)
                .is_none());
        }
    }

    #[test]
    fn web_is_session_bound_replay_protected_and_never_accepts_desktop_actions() {
        let mut auth = Auth::fresh();
        let binding = Binding {
            path: "project".into(),
            root: "root".into(),
            id: "ws".into(),
        };
        let mut packet = json!({
            "token":auth.token, "sequence":1, "sessionId":"sid", "cwd":"project",
            "tool":"ccgui_web", "request":{"action":"context"}
        });
        let raw = packet.to_string();
        let session = Some("sid");
        assert!(auth.accept(&raw, None, &binding).is_none());
        assert!(auth.accept(&raw, Some("other"), &binding).is_none());
        assert!(Auth::fresh().accept(&raw, session, &binding).is_none());
        assert_eq!(
            auth.accept(&raw, session, &binding),
            Some((Tool::Web, json!({"action":"context"})))
        );
        assert!(auth.accept(&raw, session, &binding).is_none());
        packet["request"] = json!({"action":"catalog"});
        packet["tool"] = json!("ccgui_studio");
        assert!(auth
            .accept(&packet.to_string(), session, &binding)
            .is_none());
        packet["tool"] = json!("ccgui_web");
        for action in [
            "catalog", "state", "patch", "receipt", "errors", "history", "read", "diff", "create",
            "edit", "rollback", "publish",
        ] {
            packet["sequence"] = json!(auth.sequence + 1);
            packet["request"]["action"] = json!(action);
            if action != "catalog" {
                packet["request"]["grantId"] = json!("grant");
            }
            assert_eq!(
                auth.accept(&packet.to_string(), session, &binding),
                Some((Tool::Web, packet["request"].clone()))
            );
        }
        for request in [
            json!({"action":"catalog","id":"other"}),
            json!({"action":"context","sessionId":"other"}),
            json!({"action":"state"}),
            json!({"action":"patch","grantId":null}),
            json!({"action":"publish","grantId":" "}),
            json!({"action":"approve","grantId":"grant"}),
            json!({"action":"bind","grantId":"grant"}),
            json!({"action":"webSave","grantId":"grant"}),
            json!({"action":"run","grantId":"grant"}),
            json!({"action":"list","grantId":"grant"}),
        ] {
            packet["sequence"] = json!(auth.sequence + 1);
            packet["request"] = request;
            assert!(auth
                .accept(&packet.to_string(), session, &binding)
                .is_none());
        }
    }

    #[test]
    fn inventory_is_private_and_cannot_be_used_for_other_actions() {
        let mut auth = Auth::fresh();
        let binding = Binding {
            path: "project".into(),
            root: "root".into(),
            id: "ws".into(),
        };
        let mut packet = json!({
            "token":auth.token, "sequence":1, "sessionId":"sid", "cwd":"project",
            "tool":"ccgui_studio_context", "request":{"action":"inventory"}
        });
        let raw = packet.to_string();
        assert!(auth.accept(&raw, Some("other"), &binding).is_none());
        let session = Some("sid");
        assert_eq!(
            auth.accept(&raw, session, &binding),
            Some((Tool::Context, json!({"action":"inventory"})))
        );
        assert!(auth.accept(&raw, session, &binding).is_none());
        for request in [
            json!({"action":"inventory","id":"other"}),
            json!({"action":"publish"}),
            json!({"action":"catalog"}),
            json!({"action":"list"}),
        ] {
            packet["sequence"] = json!(auth.sequence + 1);
            packet["request"] = request;
            assert!(auth
                .accept(&packet.to_string(), session, &binding)
                .is_none());
        }
    }

    #[test]
    fn studio_wraps_reads_but_preserves_receipts_for_cards() {
        for action in ["catalog", "inspect", "logs", "history"] {
            let data = json!([{"status":"pending","studio":0}]);
            assert_eq!(
                studio_result(action, data.clone()).unwrap(),
                json!({"studio":1,"action":action,"data":data})
            );
        }
        let pending = json!({"status":"pending","action":"publish","id":"notes","proposalId":"p"});
        let mut expected = pending.clone();
        expected["studio"] = json!(1);
        assert_eq!(studio_result("publish", pending).unwrap(), expected);
        let diff = json!({"status":"preview","action":"diff","id":"notes","current":null});
        assert!(studio_result("diff", diff)
            .unwrap()
            .get("current")
            .is_some());
    }

    #[test]
    fn draft_repairs_allow_three_retries_then_reset_on_success_run_or_session_change() {
        let mut retries = DraftRetries::default();
        for (run, session) in [("r1", "s1"), ("r2", "s1"), ("r2", "s2")] {
            retries.check(run, session).unwrap();
            retries.record(Err("invalid".into())).unwrap_err();
            retries.check(run, session).unwrap();
            retries.record(Ok(json!({"status":"draft"}))).unwrap();
            for attempt in 0..=3 {
                retries.check(run, session).unwrap();
                let error = retries.record(Err("invalid".into())).unwrap_err();
                assert!(error.contains("invalid"));
                assert_eq!(error.contains(RETRY_LIMIT), attempt == 3);
            }
            assert_eq!(retries.check(run, session).unwrap_err(), RETRY_LIMIT);
        }
    }

    #[test]
    fn pi_marker_is_private_even_for_invalid_packets_but_not_ordinary_questions() {
        let mut frame = json!({
            "type":"extension_ui_request","id":"rpc","method":"input","title":"ccgui:apps:v1",
            "placeholder":"not a valid packet"
        });
        assert!(reserved(&frame));
        frame["method"] = json!("select");
        assert!(!reserved(&frame));
        frame["method"] = json!("input");
        frame["title"] = json!("Real question");
        assert!(!reserved(&frame));
    }
}
