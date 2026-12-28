//! One desktop-initiated read of a settled AGY session. Loading replays the
//! transcript; it must never reach the chat event sink, logs or IPC response.

use crate::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::sync::watch;
use tokio::time::{timeout, timeout_at, Instant};

const LOAD_TIMEOUT: Duration = Duration::from_secs(15);
const USAGE_GRACE: Duration = Duration::from_millis(1500);
const ACP_ARGS: [&str; 3] = ["acp", "--stdio", "--include-default-customizations=false"];

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgySnapshot {
    used: Option<u64>,
    size: Option<u64>,
    tier: Option<String>,
}

pub(super) fn tier(result: &Value) -> Option<&str> {
    result
        .pointer("/_meta/antigravity/tier/name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.len() <= 128 && !name.contains(char::is_control))
}

fn require_session(
    conn: &rusqlite::Connection,
    workspace: &str,
    session: &str,
) -> Result<(), String> {
    if session.is_empty()
        || session.len() > 256
        || !session
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err("invalid AGY session id".into());
    }
    let found: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions
             WHERE engine='agy' AND session_id=?1 AND workspace_path=?2)",
            [session, workspace],
            |row| row.get(0),
        )
        .map_err(|_| "cannot verify AGY session")?;
    if !found {
        return Err("AGY session is not indexed in this workspace".into());
    }
    Ok(())
}

// A snapshot is lower priority than a real turn. Wake the reader and wait for
// its teardown, not the full ACP load budget. The lease is released before the
// cancellation receiver closes so a subsequent reservation can proceed.
static READERS: LazyLock<parking_lot::Mutex<HashMap<String, watch::Sender<()>>>> =
    LazyLock::new(Default::default);

struct Reading<'a> {
    session: &'a str,
    _lease: super::registry::SessionEditGuard<'a>,
    stop: watch::Receiver<()>,
}

impl<'a> Reading<'a> {
    fn begin(registry: &'a super::ProcessRegistry, session: &'a str) -> Result<Self, String> {
        let mut readers = READERS.lock();
        let lease = registry
            .begin_session_edit(session)
            .map_err(|_| "AGY session is busy")?;
        let (tx, stop) = watch::channel(());
        readers.insert(session.to_owned(), tx);
        Ok(Self {
            session,
            _lease: lease,
            stop,
        })
    }
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        READERS.lock().remove(self.session);
    }
}

pub(super) async fn cancel_for_send(session: &str) -> Result<(), String> {
    let sender = READERS.lock().get(session).cloned();
    if let Some(sender) = sender {
        sender.send_replace(());
        timeout(Duration::from_secs(3), sender.closed())
            .await
            .map_err(|_| "AGY snapshot shutdown timed out")?;
    }
    Ok(())
}

#[tauri::command]
pub async fn agy_snapshot(
    state: tauri::State<'_, AppState>,
    workspace_path: String,
    session_id: String,
) -> Result<AgySnapshot, String> {
    let db = state.db.clone();
    let (workspace, session, bin, path) = tokio::task::spawn_blocking(move || {
        require_session(&db.read(), &workspace_path, &session_id)?;
        let bin = super::agy_quota::local_binary(&db, &workspace_path)
            .map_err(|_| "AGY snapshot unavailable")?;
        Ok::<_, String>((
            workspace_path,
            session_id,
            bin,
            super::resolve::cli_search_path(),
        ))
    })
    .await
    .map_err(|_| "cannot prepare AGY snapshot")??;

    // reserve_chat_run checks the same lease while holding the launch map.
    // Take it only after binary resolution, and keep it through teardown.
    let mut reading = Reading::begin(&state.processes, &session)?;
    let mut command = super::command_for_binary(&bin);
    // Only supply the project as the ACP cwd, not as a search directory for
    // the executable or a shell wrapper. No client fs/terminal capabilities.
    command
        .args(ACP_ARGS)
        .current_dir(crate::paths::app_home())
        .env("PATH", path);
    run(command, &workspace, &session, &mut reading.stop).await
}

#[cfg(unix)]
struct ProcessGroup(u32);

#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        super::kill_process_group(self.0);
    }
}

async fn run(
    mut command: tokio::process::Command,
    workspace: &str,
    session: &str,
    stop: &mut watch::Receiver<()>,
) -> Result<AgySnapshot, String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    super::hide_console(&mut command);

    let mut child = command.spawn().map_err(|_| "cannot start AGY ACP")?;
    #[cfg(unix)]
    let tree = ProcessGroup(child.id().ok_or("missing AGY process id")?);
    #[cfg(windows)]
    let tree = super::job::assign_kill_on_close(&child);
    let result = match (child.stdin.take(), child.stdout.take()) {
        (Some(mut stdin), Some(stdout)) => {
            tokio::select! {
                biased;
                _ = stop.changed() => Err("AGY snapshot cancelled".into()),
                result = exchange(&mut stdin, BufReader::new(stdout), workspace, session) => result,
            }
        }
        _ => Err("missing AGY ACP pipes".into()),
    };
    // No detached pipe readers. ACP stays resident even after a successful
    // load; sweep the wrapper and its descendants before reaping the child.
    #[cfg(windows)]
    if tree.is_none() {
        if let Some(pid) = child.id() {
            let _ = tokio::task::spawn_blocking(move || super::kill_process_group(pid)).await;
        }
    }
    #[cfg(any(windows, unix))]
    drop(tree);
    let _ = child.start_kill();
    timeout(Duration::from_secs(2), child.wait())
        .await
        .map_err(|_| "AGY ACP shutdown timed out")?
        .map_err(|_| "cannot reap AGY ACP")?;
    result
}

// Deserialize only update metadata. In particular, don't allocate a JSON
// value tree for every replayed tool call, attachment or message chunk.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Update {
    session_update: Option<String>,
    #[serde(default)]
    used: Value,
    #[serde(default)]
    size: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Params {
    session_id: Option<String>,
    update: Option<Update>,
}

#[derive(Deserialize)]
struct Frame {
    jsonrpc: String,
    method: Option<String>,
    id: Option<Value>,
    result: Option<Value>,
    error: Option<serde::de::IgnoredAny>,
    params: Option<Params>,
}

async fn request(
    stdin: &mut (impl AsyncWrite + Unpin),
    deadline: Instant,
    id: u64,
    method: &str,
    params: Value,
) -> Result<(), String> {
    let rpc = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params});
    timeout_at(deadline, stdin.write_all(format!("{rpc}\n").as_bytes()))
        .await
        .map_err(|_| "AGY ACP write timed out")?
        .map_err(|_| "cannot write AGY ACP request".into())
}

async fn exchange(
    stdin: &mut (impl AsyncWrite + Unpin),
    mut stdout: impl AsyncBufRead + Unpin,
    workspace: &str,
    session: &str,
) -> Result<AgySnapshot, String> {
    let mut deadline = Instant::now() + LOAD_TIMEOUT;
    request(
        stdin,
        deadline,
        1,
        "initialize",
        json!({"protocolVersion":1, "clientCapabilities":{}}),
    )
    .await?;
    let mut initialized = false;
    let mut loaded = false;
    let mut snapshot = AgySnapshot::default();
    let mut line = Vec::new();
    loop {
        // Tokio polls the I/O first, so a continuously ready stream also
        // needs an explicit deadline check between frames.
        if Instant::now() >= deadline {
            return if loaded {
                Ok(snapshot)
            } else {
                Err("AGY ACP load timed out".into())
            };
        }
        line.clear();
        let mut capped = (&mut stdout).take(super::MAX_LINE_BYTES as u64 + 1);
        match timeout_at(deadline, capped.read_until(b'\n', &mut line)).await {
            Err(_) | Ok(Ok(0)) if loaded => return Ok(snapshot),
            Err(_) => return Err("AGY ACP load timed out".into()),
            Ok(Ok(0)) => return Err("AGY ACP closed before load".into()),
            Ok(Err(_)) => return Err("cannot read AGY ACP response".into()),
            Ok(Ok(n)) if n > super::MAX_LINE_BYTES => return Err("AGY ACP frame too large".into()),
            Ok(Ok(_)) => {}
        }
        let frame: Frame = serde_json::from_slice(&line).map_err(|_| "invalid AGY ACP frame")?;
        if frame.jsonrpc != "2.0" {
            return Err("invalid AGY ACP version".into());
        }
        if let Some(method) = frame.method {
            // Never service server requests (permissions, filesystem, etc.),
            // even when their id happens to match an outstanding request.
            if frame.id.is_some() {
                return Err("unexpected AGY ACP request".into());
            }
            if !initialized || method != "session/update" {
                continue;
            }
            let Some(update) = frame
                .params
                .filter(|p| p.session_id.as_deref() == Some(session))
                .and_then(|p| p.update)
                .filter(|u| u.session_update.as_deref() == Some("usage_update"))
            else {
                continue;
            };
            snapshot.used = update.used.as_u64();
            snapshot.size = update.size.as_u64().filter(|&n| n > 0);
        } else {
            let expected = if initialized { 2 } else { 1 };
            if loaded || frame.id.as_ref().and_then(Value::as_u64) != Some(expected) {
                continue;
            }
            let result = frame
                .result
                .filter(|r| r.is_object() && frame.error.is_none())
                .ok_or("AGY ACP request failed")?;
            if !initialized {
                if result["protocolVersion"] != 1 {
                    return Err("unsupported AGY ACP protocol".into());
                }
                request(
                    stdin,
                    deadline,
                    2,
                    "session/load",
                    json!({"sessionId":session, "cwd":workspace, "mcpServers":[]}),
                )
                .await?;
                initialized = true;
                continue;
            }
            if result
                .get("sessionId")
                .is_some_and(|id| id.as_str() != Some(session))
            {
                return Err("AGY ACP returned a different session".into());
            }
            loaded = true;
            snapshot.tier = tier(&result).map(str::to_owned);
            // An update can precede load, arrive a little later, or never
            // arrive. Noise must not restart the post-load deadline.
            deadline = Instant::now() + USAGE_GRACE;
        }
        if loaded && snapshot.used.is_some() && snapshot.size.is_some() {
            return Ok(snapshot);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn send_cancels_only_its_reader_and_waits_for_release() {
        let registry = super::super::ProcessRegistry::default();
        let mut reading = Reading::begin(&registry, "agy-snapshot-test").unwrap();
        assert!(Reading::begin(&registry, "agy-snapshot-test").is_err());
        cancel_for_send("other").await.unwrap();
        assert!(!reading.stop.has_changed().unwrap());
        let (sent, ()) = tokio::join!(cancel_for_send("agy-snapshot-test"), async move {
            reading.stop.changed().await.unwrap();
            drop(reading);
        });
        sent.unwrap();
        registry
            .ensure_session_not_editing(Some("agy-snapshot-test"))
            .unwrap();
    }

    #[test]
    fn indexed_session_must_match_engine_and_workspace_exactly() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions(engine TEXT, session_id TEXT, workspace_path TEXT);
             INSERT INTO sessions VALUES ('agy','conv_1','/work'), ('agy','../other','/work'),
                                         ('agy','child','/work/a'), ('codex','other','/work');",
        )
        .unwrap();
        require_session(&conn, "/work", "conv_1").unwrap();
        for id in [
            "", "conv_1 ", "Conv_1", "../other", "other", "child", "unknown",
        ] {
            assert!(require_session(&conn, "/work", id).is_err());
        }
    }

    const INIT: &str = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"_meta":{"antigravity":{"tier":true}}}}"#;
    const LOAD: &str = r#"{"jsonrpc":"2.0","id":2,"result":{"_meta":{"antigravity":{"tier":{"id":"private","name":"Pro"},"email":"private"}}}}"#;
    const UPDATE: &str = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"usage_update","used":0,"size":512000,"cost":{"amount":1}}}}"#;

    #[tokio::test]
    async fn projects_only_selected_session_in_either_order_and_writes_only_two_requests() {
        assert_eq!(
            ACP_ARGS,
            ["acp", "--stdio", "--include-default-customizations=false"]
        );
        for (first, last) in [(LOAD, UPDATE), (UPDATE, LOAD)] {
            let wrong = UPDATE
                .replace(r#""s""#, r#""other""#)
                .replace("512000", "1");
            let history = UPDATE
                .replace("usage_update", "agent_message_chunk")
                .replace("512000", "2");
            let input = format!("{INIT}\n{wrong}\n{history}\n{first}\n{last}\n");
            let mut writes = Vec::new();
            let snapshot = exchange(&mut writes, input.as_bytes(), "/work path", "s")
                .await
                .unwrap();
            assert_eq!(
                serde_json::to_value(snapshot).unwrap(),
                json!({"used":0,"size":512000,"tier":"Pro"})
            );
            let requests: Vec<Value> = std::str::from_utf8(&writes)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(
                requests,
                vec![
                    json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}),
                    json!({"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s","cwd":"/work path","mcpServers":[]}}),
                ]
            );
        }
    }

    #[tokio::test]
    async fn update_is_not_success_without_load_and_server_requests_are_never_answered() {
        for reply in [
            r#"{"jsonrpc":"2.0","id":2,"error":{"message":"private"}}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"session/request_permission","params":{}}"#,
            r#"{"jsonrpc":"2.0","id":3,"result":{}}"#,
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"other"}}"#,
        ] {
            let input = format!("{INIT}\n{UPDATE}\n{reply}\n");
            let mut writes = Vec::new();
            let result = exchange(&mut writes, input.as_bytes(), "/work", "s").await;
            assert!(!result.err().unwrap().contains("private"));
            assert_eq!(writes.iter().filter(|&&c| c == b'\n').count(), 2);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_pipe_before_load_fails_after_load_returns_nullable_fields() {
        let (mut peer, output) = tokio::io::duplex(1024);
        peer.write_all(format!("{INIT}\n{UPDATE}\n").as_bytes())
            .await
            .unwrap();
        assert!(
            exchange(&mut Vec::new(), BufReader::new(output), "/work", "s")
                .await
                .is_err()
        );

        let (mut peer, output) = tokio::io::duplex(1024);
        let invalid = UPDATE
            .replace("512000", "0")
            .replace(r#""used":0"#, r#""used":-1"#);
        peer.write_all(format!("{INIT}\n{LOAD}\n{invalid}\n").as_bytes())
            .await
            .unwrap();
        let snapshot = exchange(&mut Vec::new(), BufReader::new(output), "/work", "s")
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(snapshot).unwrap(),
            json!({"used":null,"size":null,"tier":"Pro"})
        );
    }
}
