//! Desktop-only account quotas. The CLI owns authentication and refreshes its
//! own quota state; the app never needs a token, a model turn or a HUD hook.
use crate::{db::Db, workspace_extensions, AppState};
use serde::Serialize;
use serde_json::Value;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::io::AsyncReadExt;

const UNAVAILABLE: &str = "AGY_QUOTA_UNAVAILABLE";
const MAX_BYTES: u64 = 256 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyQuotaBucket {
    id: String,
    group: String,
    window: String,
    remaining_fraction: f64,
    reset_time: String,
}

pub(super) fn local_binary(db: &Db, workspace: &str) -> Result<String, String> {
    if !Path::new(workspace).is_absolute()
        || workspace_extensions::wsl_share(workspace)
        || !db.local_workspace_paths()?.iter().any(|p| p == workspace)
    {
        return Err("AGY_LOCAL_WORKSPACE_REQUIRED".into());
    }
    crate::config::ensure_engine_enabled("agy")?;
    let settings = crate::settings::read_settings()?;
    super::resolved_engine_bin(&settings, "agy")
        .filter(|bin| Path::new(bin).is_absolute())
        .ok_or_else(|| "AGY_NOT_INSTALLED".into())
}

fn label(value: &Value) -> Option<&str> {
    let s = value.as_str()?.trim();
    (!s.is_empty() && s.len() <= 160 && !s.chars().any(char::is_control)).then_some(s)
}

fn parse_quota(raw: &[u8]) -> Result<Vec<AgyQuotaBucket>, String> {
    let doc: Value = serde_json::from_slice(raw).map_err(|_| UNAVAILABLE)?;
    let command = &doc["command"];
    if doc["status"] != "SUCCESS" || command["name"] != "usage" {
        return Err(UNAVAILABLE.into());
    }
    let mut result = Vec::new();
    for group in command["data"]["groups"].as_array().ok_or(UNAVAILABLE)? {
        let Some(name) = label(&group["name"]) else {
            continue;
        };
        for bucket in group["buckets"].as_array().into_iter().flatten() {
            let (Some(id), Some(window), Some(remaining), Some(reset)) = (
                label(&bucket["id"]),
                label(&bucket["window"]),
                bucket["remaining_fraction"].as_f64(),
                label(&bucket["reset_time"]),
            ) else {
                continue;
            };
            // A missing value is not a zero balance. Never infer another
            // provider's window from the array order or a human-readable name.
            if !matches!(window, "5h" | "weekly")
                || bucket["disabled"] == true
                || !(0.0..=1.0).contains(&remaining)
                || chrono::DateTime::parse_from_rfc3339(reset).is_err()
            {
                continue;
            }
            if result.len() >= 64 || result.iter().any(|row: &AgyQuotaBucket| row.id == id) {
                return Err(UNAVAILABLE.into());
            }
            result.push(AgyQuotaBucket {
                id: id.into(),
                group: name.into(),
                window: window.into(),
                remaining_fraction: remaining,
                reset_time: reset.into(),
            });
        }
    }
    if result.is_empty() {
        return Err(UNAVAILABLE.into());
    }
    Ok(result)
}

#[tauri::command]
pub async fn agy_quota(
    state: tauri::State<'_, AppState>,
    workspace_path: String,
) -> Result<Vec<AgyQuotaBucket>, String> {
    let db = state.db.clone();
    let (bin, path) = tauri::async_runtime::spawn_blocking(move || {
        local_binary(&db, &workspace_path).map(|bin| (bin, super::resolve::cli_search_path()))
    })
    .await
    .map_err(|_| UNAVAILABLE)?
    .map_err(|_| UNAVAILABLE)?;

    // Account-only command: never use the untrusted chat workspace as cwd.
    // Keep diagnostics out of IPC (they may contain account identifiers).
    let mut cmd = super::command_for_binary(&bin);
    cmd.args(["usage", "--json"])
        .env("PATH", path)
        .current_dir(crate::paths::app_home())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    super::hide_console(&mut cmd);
    let mut child = cmd.spawn().map_err(|_| UNAVAILABLE)?;
    #[cfg(windows)]
    let _job = super::job::assign_kill_on_close(&child);
    #[cfg(unix)]
    let pid = child.id();
    let mut stdout = child.stdout.take().ok_or(UNAVAILABLE)?.take(MAX_BYTES + 1);
    let mut bytes = Vec::new();
    let status = tokio::time::timeout(Duration::from_secs(20), async {
        stdout
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| UNAVAILABLE)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(UNAVAILABLE);
        }
        child.wait().await.map_err(|_| UNAVAILABLE)
    })
    .await;
    match status {
        Ok(Ok(exit)) if exit.success() => parse_quota(&bytes),
        Ok(Ok(_)) => Err(UNAVAILABLE.into()),
        _ => {
            #[cfg(unix)]
            if let Some(pid) = pid {
                super::kill_process_group(pid);
            }
            let _ = child.kill().await;
            Err(UNAVAILABLE.into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bucket(id: &str, window: &str, fraction: f64) -> Value {
        json!({"id": id, "window": window, "remaining_fraction": fraction,
               "reset_time": "2026-12-29T15:29:00+08:00"})
    }

    fn reply(rows: Value) -> Value {
        json!({"status":"SUCCESS", "response":"private", "command":{"name":"usage",
            "data":{"groups":[{"name":"Gemini Models","buckets":rows}]}}})
    }

    #[test]
    fn preserves_both_windows_zero_and_model_groups_without_leaking_response() {
        let mut doc = reply(json!([
            bucket("gemini-weekly", "weekly", 0.0),
            bucket("gemini-5h", "5h", 0.41),
        ]));
        doc["command"]["data"]["groups"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"Other","buckets":[bucket("3p-5h", "5h", 1.0)]}));
        let rows = parse_quota(doc.to_string().as_bytes()).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].remaining_fraction, 0.0);
        assert_eq!(rows[1].window, "5h");
        assert_eq!(rows[2].group, "Other");
        let projected = serde_json::to_value(rows).unwrap();
        assert_eq!(projected[1]["remainingFraction"], 0.41);
        assert_eq!(projected[1]["resetTime"], "2026-12-29T15:29:00+08:00");
        assert!(!projected.to_string().contains("private"));
    }

    #[test]
    fn ignores_unusable_buckets_and_rejects_ambiguous_or_failed_reports() {
        let valid = bucket("a", "weekly", 0.5);
        let mut invalid = bucket("b", "5h", 0.1);
        invalid["reset_time"] = json!("no timestamp");
        let mut disabled = bucket("c", "5h", 0.2);
        disabled["disabled"] = json!(true);
        let mut doc = reply(json!([
            invalid,
            disabled,
            {},
            bucket("d", "5h", 1.1),
            bucket("e", "unknown", 1.0),
        ]));
        assert!(parse_quota(doc.to_string().as_bytes()).is_err());
        let rows = &mut doc["command"]["data"]["groups"][0]["buckets"];
        rows.as_array_mut().unwrap().push(valid.clone());
        assert_eq!(parse_quota(doc.to_string().as_bytes()).unwrap().len(), 1);
        let duplicate = reply(json!([valid, valid]));
        assert!(parse_quota(duplicate.to_string().as_bytes()).is_err());
        doc["status"] = json!("ERROR");
        assert!(parse_quota(doc.to_string().as_bytes()).is_err());
        assert_eq!(parse_quota(b"bad response").unwrap_err(), UNAVAILABLE);
    }

    #[test]
    fn rejects_unknown_and_remote_registrations_before_cli_resolution() {
        let scratch = crate::plugins::test_support::Scratch::new();
        let db = Db::open_at(&scratch.path("app.db")).unwrap();
        let path = scratch.path("remote").to_string_lossy().into_owned();
        assert_eq!(
            local_binary(&db, &path).unwrap_err(),
            "AGY_LOCAL_WORKSPACE_REQUIRED"
        );
        db.0.lock()
            .execute(
                r#"INSERT INTO workspaces(id,path,name,meta) VALUES ('a',?1,'A','{"wsl":{}}')"#,
                [&path],
            )
            .unwrap();
        assert_eq!(
            local_binary(&db, &path).unwrap_err(),
            "AGY_LOCAL_WORKSPACE_REQUIRED"
        );
    }
}
