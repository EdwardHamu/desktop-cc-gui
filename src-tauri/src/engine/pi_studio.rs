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
    app: tauri::AppHandle,
}

// Deliberately not Debug or serialized. One fresh secret per child; the
// monotone counter survives handoffs to the same desktop chat process.
struct Auth {
    token: String,
    sequence: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Packet {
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

    fn accept(&mut self, body: &str, session: Option<&str>, binding: &Binding) -> Option<Value> {
        let packet: Packet = serde_json::from_str(body).ok()?;
        if self.token != packet.token
            || packet.sequence <= self.sequence
            || Some(packet.session_id.as_str()) != session
            || !binding.matches(&packet.cwd)
        {
            return None;
        }
        self.sequence = packet.sequence;
        // Validation of the app, its revision, tools and values is always
        // delegated to agent_request, never to the desktop command.
        match packet.request["action"].as_str()? {
            "catalog" | "list" | "add" => Some(packet.request),
            _ => None,
        }
    }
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
            app,
        })
    }

    async fn request(
        &mut self,
        ctx: &RunContext,
        body: &str,
        session: Option<&str>,
    ) -> Result<Value, String> {
        let request = self
            .auth
            .accept(body, session, &self.binding)
            .ok_or(UNAVAILABLE)?;
        let db = ctx.core.db.clone().ok_or(UNAVAILABLE)?;
        let binding = self.binding.clone();
        let app = self.app.clone();
        let killed = Arc::clone(&ctx.killed);
        tokio::task::spawn_blocking(move || {
            if Binding::capture(&db, &binding.path).as_ref() != Some(&binding)
                || killed.load(Ordering::SeqCst)
            {
                return Err(UNAVAILABLE.into());
            }
            let adding = request["action"] == "add";
            let data =
                crate::plugin_studio::agent_request(&db, &binding.path, &binding.id, request)?;
            // Notify after commit, even if the reader is interrupted while
            // the DB call runs. Never invite a duplicate add on emit failure.
            if adding && app.emit("ccgui-studio-changed", ()).is_err() {
                eprintln!("[studio] could not announce committed Pi add");
            }
            Ok(data)
        })
        .await
        .map_err(|_| "Workspace app request failed")?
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
        assert_eq!(auth.accept(&raw, session, &binding), Some(request));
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
