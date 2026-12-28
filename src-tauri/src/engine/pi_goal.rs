//! Desktop-only pi-goal. Read native session checkpoints, never run Pi or load
//! extensions. The only writable document is the global pi-goal.json.
use crate::{db::Db, workspace_extensions};
use parking_lot::Mutex;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

const SETTINGS: &str = "pi-goal.json";
const MAX_SETTINGS: usize = 4 * 1024 * 1024;
const MAX_SAFE: u64 = (1 << 53) - 1;
const UNSAFE: &str = "Unsafe Pi goal file or directory.";
const INVALID_SETTINGS: &str = "Invalid pi-goal.json settings.";
const CHANGED: &str = "Pi goal settings changed; reload before saving.";
const NOT_INDEXED: &str = "PI_GOAL_SESSION_NOT_INDEXED";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiGoalState {
    pub id: String,
    pub text: String,
    pub status: String,
    pub token_budget: Option<u64>,
    pub tokens_used: f64,
    pub iteration: f64,
    pub automatic_model_turns: u64,
    pub waiting: bool,
    pub updated_at: f64,
    pub safety_pause_cause: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiGoalLimits {
    pub automatic_turns: Option<u64>,
    pub no_progress_turns: Option<u64>,
    pub revision: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiGoalSnapshot {
    pub goal: Option<PiGoalState>,
    pub limits: PiGoalLimits,
}

#[tauri::command]
pub async fn pi_goal_read(
    db: tauri::State<'_, Arc<Db>>,
    workspace_path: String,
    session_id: Option<String>,
) -> Result<PiGoalSnapshot, String> {
    let db = Arc::clone(db.inner());
    tauri::async_runtime::spawn_blocking(move || {
        crate::config::ensure_engine_enabled("pi")?;
        let agent = super::pi_family_auth::agent_dir("pi")?;
        let root = authorize(&db, &workspace_path, &agent)?;
        let goal = match session_id {
            None => None,
            Some(id) => {
                let path = session_path(&db, &workspace_path, &id, &agent, &root)?;
                read_session(&path, &id, &root)?
            }
        };
        let limits = parse_limits(read_settings(&agent)?.as_deref())?;
        Ok(PiGoalSnapshot { goal, limits })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pi_goal_limits_write(
    db: tauri::State<'_, Arc<Db>>,
    workspace_path: String,
    automatic_turns: Option<u64>,
    no_progress_turns: Option<u64>,
    revision: String,
) -> Result<PiGoalLimits, String> {
    let db = Arc::clone(db.inner());
    tauri::async_runtime::spawn_blocking(move || {
        crate::config::ensure_engine_enabled("pi")?;
        let agent = super::pi_family_auth::agent_dir("pi")?;
        authorize(&db, &workspace_path, &agent)?;
        save_limits(&agent, automatic_turns, no_progress_turns, &revision)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn authorize(db: &Db, workspace: &str, agent: &Path) -> Result<PathBuf, String> {
    if workspace_extensions::wsl_share(workspace)
        || !db.local_workspace_paths()?.iter().any(|p| p == workspace)
    {
        return Err("Pi goals require a registered local workspace.".into());
    }
    // Only the desktop's identity-pinned Pi trust record can authorize an
    // alias. The physical workspace, agent and session tree must be link-free.
    let root = if let Some(root) = workspace_extensions::trusted_pi_root(db, workspace, None)? {
        root
    } else {
        if !directory_exists(Path::new(workspace))? {
            return Err("Pi workspace is missing.".into());
        }
        dunce::canonicalize(workspace).map_err(|e| e.to_string())?
    };
    if !directory_exists(&root)? {
        return Err("Pi workspace is missing.".into());
    }
    if same_path(agent, &root.join(".pi")) {
        return Err("Pi global and project directories must be separate.".into());
    }
    directory_exists(agent)?;
    Ok(root)
}

// First-turn live controls can precede creation of the transcript.
pub(super) fn control_root(db: &Db, workspace: &str) -> Result<PathBuf, String> {
    crate::config::ensure_engine_enabled("pi")?;
    authorize(db, workspace, &super::pi_family_auth::agent_dir("pi")?)
}

/// Resolve an original (non-path) session id for a goal launch. Use the
/// verified filename in argv rather than letting Pi resolve a prefix again.
pub(super) fn verified_session_path(
    db: &Db,
    workspace: &str,
    id: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    crate::config::ensure_engine_enabled("pi")?;
    let agent = super::pi_family_auth::agent_dir("pi")?;
    let root = authorize(db, workspace, &agent)?;
    let Some(id) = id else { return Ok(None) };
    let path = session_path(db, workspace, id, &agent, &root)?;
    let (mut file, _) = open_file(&path)?.ok_or(NOT_INDEXED)?;
    read_header(&mut file, id, &root)?;
    Ok(Some(path))
}

fn session_path(
    db: &Db,
    workspace: &str,
    id: &str,
    agent: &Path,
    root: &Path,
) -> Result<PathBuf, String> {
    if !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        || !id.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric)
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err("Invalid Pi session id.".into());
    }
    let binding: Option<(String, String)> = db
        .read()
        .query_row(
            "SELECT workspace_path,file_path FROM sessions WHERE engine='pi' AND session_id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let base = agent.join("sessions");
    if let Some((owner, raw)) = binding {
        let path = PathBuf::from(raw);
        // A conflicting or stale binding must never activate fallback discovery.
        let matches_owner = owner == workspace
            || (root.to_str() == Some(owner.as_str())
                && workspace_extensions::trusted_pi_root(db, workspace, None)?.as_deref()
                    == Some(root));
        if !matches_owner
            || !path
                .parent()
                .and_then(Path::parent)
                .is_some_and(|p| same_path(p, &base))
            || path.extension().and_then(|s| s.to_str()) != Some("jsonl")
            || path
                .file_name()
                .is_some_and(|n| n.to_string_lossy().contains(':'))
        {
            return Err(UNSAFE.into());
        }
        return Ok(path);
    }
    // An active first turn can predate the scanner. Match Pi 1.10's
    // getDefaultSessionDirPath and exact filename suffix, not a prefix search.
    let dir = session_dir(agent, root)?;
    if !directory_exists(&dir)? {
        return Err(NOT_INDEXED.into());
    }
    let suffix = format!("_{id}.jsonl");
    let mut found = None;
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|n| n.ends_with(&suffix))
            && found.replace(entry.path()).is_some()
        {
            return Err(NOT_INDEXED.into());
        }
    }
    found.ok_or_else(|| NOT_INDEXED.into())
}

fn session_dir(agent: &Path, root: &Path) -> Result<PathBuf, String> {
    let cwd = root.to_str().ok_or(UNSAFE)?;
    let key = cwd
        .strip_prefix(['/', '\\'])
        .unwrap_or(cwd)
        .replace(['/', '\\', ':'], "-");
    Ok(agent.join("sessions").join(format!("--{key}--")))
}

// The compaction module's path guards are private. Apply the same no-follow
// policy to every component and check the opened handle (including hard links).
pub(super) fn same_path(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        let key = |p: &Path| p.to_string_lossy().replace('/', "\\").to_lowercase();
        key(a) == key(b)
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn linked(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true; // Includes junctions, not just symbolic links.
        }
    }
    meta.file_type().is_symlink()
}

fn metadata(path: &Path) -> Result<Option<Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if linked(&meta) => Err("Pi goal cannot use links.".into()),
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Check Pi goal: {e}")),
    }
}

fn directory_exists(dir: &Path) -> Result<bool, String> {
    if !dir.is_absolute() || dir.components().any(|c| c == Component::ParentDir) {
        return Err("Expected an absolute local Pi directory.".into());
    }
    #[cfg(windows)]
    if !matches!(
        dir.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_))
    ) {
        return Err("Pi goals require a local drive.".into());
    }
    for path in dir.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if !path.is_absolute() {
            continue; // Windows drive prefix without its root separator.
        }
        match metadata(path)? {
            Some(meta) if meta.is_dir() => (),
            Some(_) => return Err("Expected a Pi goal directory.".into()),
            None => return Ok(false),
        }
    }
    Ok(true)
}

fn file_identity(file: &File) -> Result<(u64, u64), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let m = file.metadata().map_err(|e| e.to_string())?;
        if m.nlink() != 1 {
            return Err(UNSAFE.into());
        }
        Ok((m.dev(), m.ino()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the file owns the handle throughout and info is writable.
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(|e| e.to_string())?;
        if info.nNumberOfLinks != 1 {
            return Err(UNSAFE.into());
        }
        let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        Ok((u64::from(info.dwVolumeSerialNumber), index))
    }
}

fn open_file(path: &Path) -> Result<Option<(File, (u64, u64))>, String> {
    let dir = path.parent().ok_or(UNSAFE)?;
    if !directory_exists(dir)? {
        return Ok(None);
    }
    let Some(meta) = metadata(path)? else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Err(UNSAFE.into());
    }
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options
        .read(true)
        .open(path)
        .map_err(|e| format!("Open Pi goal file: {e}"))?;
    let opened = file.metadata().map_err(|e| e.to_string())?;
    if !opened.is_file() || linked(&opened) || !directory_exists(dir)? {
        return Err(UNSAFE.into());
    }
    let identity = file_identity(&file)?;
    Ok(Some((file, identity)))
}

fn read_settings(agent: &Path) -> Result<Option<String>, String> {
    let Some((file, _)) = open_file(&agent.join(SETTINGS))? else {
        return Ok(None);
    };
    let mut text = String::new();
    file.take(MAX_SETTINGS as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|e| format!("Read pi-goal.json: {e}"))?;
    if text.len() > MAX_SETTINGS {
        return Err("pi-goal.json is too large.".into());
    }
    Ok(Some(text))
}

fn safe_number(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|n| *n >= 0.0 && *n <= MAX_SAFE as f64 && n.fract() == 0.0)
        .map(|n| n as u64)
}

fn parse_limits(text: Option<&str>) -> Result<PiGoalLimits, String> {
    let doc: Value = serde_json::from_str(text.unwrap_or("{}")).map_err(|_| INVALID_SETTINGS)?;
    // settings.ts rejects the whole document if any known section is malformed.
    if !doc.is_object()
        || ["rpc", "completionSummary", "continuationLimits"]
            .iter()
            .any(|key| doc.get(*key).is_some_and(|v| !v.is_object()))
        || doc.get("retryUsageLimits").is_some_and(|v| !v.is_boolean())
        || doc.get("defaultWaitDelayMs").is_some_and(|v| {
            !v.is_null() && !matches!(safe_number(v), Some(10_000..=2_147_483_647))
        })
        || ["rpc", "completionSummary"]
            .iter()
            .any(|key| doc[*key].get("enabled").is_some_and(|v| !v.is_boolean()))
        || doc["completionSummary"]
            .get("template")
            .is_some_and(|v| !v.is_string())
    {
        return Err(INVALID_SETTINGS.into());
    }
    let limit = |key: &str, default| match doc["continuationLimits"].get(key) {
        None => Ok(Some(default)),
        Some(Value::Null) => Ok(None),
        Some(v) => safe_number(v)
            .filter(|n| *n > 0)
            .map(Some)
            .ok_or(INVALID_SETTINGS),
    };
    let mut hash = Sha256::new();
    hash.update([text.is_some() as u8]);
    hash.update(text.unwrap_or_default().as_bytes());
    Ok(PiGoalLimits {
        automatic_turns: limit("automaticTurns", 25)?,
        no_progress_turns: limit("noProgressTurns", 3)?,
        revision: format!("{:x}", hash.finalize()),
    })
}

// Patch just two leaves, preserving even non-round-trippable unrelated numbers.
fn set_field(text: &mut String, path: &[&str], mut value: Value) -> Result<(), String> {
    use serde_json::value::RawValue;

    let mut raw = text.trim();
    for (i, key) in path.iter().enumerate() {
        let fields: HashMap<String, &RawValue> =
            serde_json::from_str(raw).map_err(|_| INVALID_SETTINGS)?;
        if let Some(&field) = fields.get(*key) {
            raw = field.get();
        } else {
            for child in path[i + 1..].iter().rev() {
                value = json!({ (*child): value });
            }
            let comma = if fields.is_empty() { "" } else { "," };
            let pos = raw.as_ptr() as usize - text.as_ptr() as usize + raw.len() - 1;
            text.insert_str(pos, &format!("{comma}{}:{value}", json!(key)));
            return Ok(());
        }
    }
    let start = raw.as_ptr() as usize - text.as_ptr() as usize;
    text.replace_range(start..start + raw.len(), &value.to_string());
    Ok(())
}

fn save_limits(
    agent: &Path,
    automatic: Option<u64>,
    no_progress: Option<u64>,
    revision: &str,
) -> Result<PiGoalLimits, String> {
    if [automatic, no_progress]
        .into_iter()
        .flatten()
        .any(|n| n == 0 || n > MAX_SAFE)
    {
        return Err("Pi goal limits must be positive safe integers or null.".into());
    }
    // Serialize desktop CAS operations across all workspaces. The plugin uses
    // rename without a shared lock; recheck all bytes immediately before replace.
    static WRITER: Mutex<()> = Mutex::new(());
    let _guard = WRITER.lock();
    let original = read_settings(agent)?;
    if parse_limits(original.as_deref())?.revision != revision {
        return Err(CHANGED.into());
    }
    let mut next = original.clone().unwrap_or_else(|| "{}\n".into());
    set_field(
        &mut next,
        &["continuationLimits", "automaticTurns"],
        json!(automatic),
    )?;
    set_field(
        &mut next,
        &["continuationLimits", "noProgressTurns"],
        json!(no_progress),
    )?;
    if next.len() > MAX_SETTINGS {
        return Err("pi-goal.json is too large.".into());
    }
    let result = parse_limits(Some(&next))?;
    if !directory_exists(agent)? {
        fs::create_dir_all(agent).map_err(|e| format!("Create Pi agent directory: {e}"))?;
    }
    let target = agent.join(SETTINGS);
    if read_settings(agent)? != original
        || metadata(&target)?.is_some_and(|m| m.permissions().readonly())
    {
        return Err(CHANGED.into());
    }
    crate::settings::atomic_replace(&target, &next)?;
    Ok(result)
}

fn valid_wait(wait: &Value) -> bool {
    let Some(reason) = wait["reason"].as_str().map(str::trim) else {
        return false;
    };
    if reason.is_empty() || reason.encode_utf16().count() > 1000 {
        return false;
    }
    if let Some(scope) = wait.get("usageLimit") {
        if wait.get("resumeAt").is_none()
            || ["provider", "model", "api"]
                .iter()
                .any(|key| !scope[*key].is_string())
        {
            return false;
        }
    }
    wait.get("resumeAt")
        .is_none_or(|v| matches!(safe_number(v), Some(0..=8_640_000_000_000_000)))
}

struct Checkpoint {
    source: String,
    goal: PiGoalState,
}

// Project a single native checkpoint. A compact run must point to the same
// full checkpoint through every intervening goal-state on this branch.
fn checkpoint(entry_id: &str, data: &Value, parent: Option<&Checkpoint>) -> Option<Checkpoint> {
    let goal = &data["goal"];
    let id = goal["id"].as_str()?;
    let status = goal["status"].as_str()?;
    if id.is_empty()
        || id.trim() != id
        || !matches!(
            status,
            "active" | "paused" | "blocked" | "usage_limited" | "budget_limited" | "complete"
        )
        || ["queue", "goals", "pendingAction", "pendingUnshift"]
            .iter()
            .any(|k| data.get(*k).is_some())
        || ["startedAt", "timeUsedSeconds", "baselineTokens"]
            .iter()
            .any(|k| !goal[*k].is_number())
        || goal.get("activeStartedAt").is_some_and(|v| !v.is_number())
        || goal
            .get("safetyResetPending")
            .is_some_and(|v| !v.is_boolean())
    {
        return None;
    }
    let (source, text) = if let Some(value) = goal.get("text") {
        let text = value.as_str()?;
        if text.trim().is_empty() || text.encode_utf16().count() > 4000 {
            return None;
        }
        (entry_id, text)
    } else {
        let prior = parent?;
        let source = data["objectiveEntryId"].as_str()?;
        // A complete checkpoint is visible as history, never a live objective.
        if prior.source != source
            || prior.goal.id != id
            || prior.goal.status == "complete"
            || status == "complete"
        {
            return None;
        }
        (source, prior.goal.text.as_str())
    };
    let updated_at = goal["updatedAt"].as_f64()?;
    Some(Checkpoint {
        source: source.to_owned(),
        goal: PiGoalState {
            id: id.to_owned(),
            text: text.to_owned(),
            status: status.to_owned(),
            token_budget: safe_number(&goal["tokenBudget"]).filter(|n| *n > 0),
            tokens_used: goal["tokensUsed"].as_f64()?.max(0.0),
            iteration: goal["iteration"].as_f64()?.floor().max(0.0),
            automatic_model_turns: safe_number(&goal["automaticModelTurns"]).unwrap_or_default(),
            waiting: status == "active" && valid_wait(&goal["waiting"]),
            updated_at: if updated_at >= 0.0 {
                updated_at
            } else {
                SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as f64
            },
            safety_pause_cause: goal["safetyPauseCause"]
                .as_str()
                .filter(|s| matches!(*s, "continuation_limit" | "no_progress"))
                .map(str::to_owned),
        },
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry<'a> {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    parent_id: Option<String>,
    custom_type: Option<String>,
    #[serde(borrow)]
    data: Option<&'a serde_json::value::RawValue>,
}

// Older releases used a plural entry. Pi consults it only on branches
// without any canonical entry, including a canonical clear.
fn legacy_checkpoint(id: &str, data: &Value) -> Option<Checkpoint> {
    let Some(goals) = data.get("goals") else {
        return checkpoint(id, data, None).filter(|c| c.goal.status != "complete");
    };
    if ["goal", "queue", "pendingAction", "pendingUnshift"]
        .iter()
        .any(|key| data.get(*key).is_some())
    {
        return None;
    }
    let mut result = None;
    for goal in goals.as_array()? {
        let c = checkpoint(id, &json!({"goal":goal}), None)?;
        if c.goal.status != "complete" && result.replace(c).is_some() {
            return None;
        }
    }
    result
}

#[derive(Clone, Default)]
struct BranchState {
    canonical: bool,
    current: Option<Arc<Checkpoint>>,
}

#[derive(Default)]
struct Branches {
    // Pi restores the last entry as leaf. Propagating only via parentId is
    // equivalent to walking getBranch() backwards, also for labels/compactions.
    entries: HashMap<String, BranchState>,
    leaf: Option<Arc<Checkpoint>>,
    bytes: usize,
}

impl Branches {
    fn append(&mut self, line: &[u8]) -> Result<(), String> {
        // Ignore malformed JSON like Pi; never retain message/tool bodies.
        let entry = match serde_json::from_slice::<Entry<'_>>(line) {
            Ok(entry) => entry,
            Err(e) if e.is_syntax() || e.is_eof() => return Ok(()),
            Err(_) => return Err("Invalid Pi session entry.".into()),
        };
        if entry.kind == "session" || entry.id.is_empty() || self.entries.contains_key(&entry.id) {
            return Err("Ambiguous Pi session entry.".into());
        }
        let mut next = match entry.parent_id.as_deref() {
            None | Some("") => BranchState::default(),
            Some(id) => self
                .entries
                .get(id)
                .ok_or("Invalid Pi session parent.")?
                .clone(),
        };
        let canonical = entry.custom_type.as_deref() == Some("goal-state");
        let legacy = !next.canonical && entry.custom_type.as_deref() == Some("goals-state");
        if entry.kind == "custom" && (canonical || legacy) {
            let parent = next.current.as_deref().filter(|_| next.canonical);
            let data = entry
                .data
                .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok());
            let current = data.as_ref().and_then(|data| {
                if canonical {
                    checkpoint(&entry.id, data, parent)
                } else {
                    legacy_checkpoint(&entry.id, data)
                }
            });
            next.canonical = canonical;
            next.current = current.map(|c| {
                self.bytes += 256 + c.goal.text.len() + c.goal.id.len() + c.source.len();
                Arc::new(c)
            });
        }
        self.bytes += 96 + entry.id.len();
        if self.bytes > 16 * 1024 * 1024 {
            return Err("Pi goal branch index is too large.".into());
        }
        self.leaf = next.current.clone();
        self.entries.insert(entry.id, next);
        Ok(())
    }
}

struct Cached {
    path: PathBuf,
    identity: (u64, u64),
    modified: SystemTime,
    size: u64,
    header: [u8; 32],
    tail: [u8; 32],
    newline: bool,
    branches: Branches,
}

static CACHE: Mutex<VecDeque<Cached>> = Mutex::new(VecDeque::new());

fn tail(file: &mut File, end: u64) -> std::io::Result<([u8; 32], bool)> {
    let mut bytes = [0; 4096];
    let len = end.min(bytes.len() as u64) as usize;
    file.seek(SeekFrom::Start(end - len as u64))?;
    file.read_exact(&mut bytes[..len])?;
    Ok((
        Sha256::digest(&bytes[..len]).into(),
        bytes[..len].last() == Some(&b'\n'),
    ))
}

fn read_header(file: &mut File, id: &str, root: &Path) -> Result<(u64, [u8; 32]), String> {
    const MAX_HEADER: u64 = 1024 * 1024;
    let mut reader = BufReader::new(file.take(MAX_HEADER + 1));
    let mut line = Vec::new();
    let mut offset = 0;
    loop {
        line.clear();
        let n = reader
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("Missing Pi session header.".into());
        }
        offset += n as u64;
        if offset > MAX_HEADER {
            return Err("Pi session header is too large.".into());
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let header: Value =
            serde_json::from_slice(&line).map_err(|_| "Invalid Pi session header.")?;
        if header["type"] != "session"
            || header["id"].as_str() != Some(id)
            || !header["cwd"]
                .as_str()
                .is_some_and(|cwd| same_path(Path::new(cwd), root))
        {
            return Err("Pi session header does not match this workspace and session.".into());
        }
        return Ok((offset, Sha256::digest(&line).into()));
    }
}

fn read_session(path: &Path, id: &str, root: &Path) -> Result<Option<PiGoalState>, String> {
    let Some((mut file, identity)) = open_file(path)? else {
        return Err(NOT_INDEXED.into());
    };
    let meta = file.metadata().map_err(|e| e.to_string())?;
    let size = meta.len();
    let modified = meta.modified().map_err(|e| e.to_string())?;
    // Revalidate the header even on a hit. Never trust a cwd as an I/O path.
    let (header_size, header) = read_header(&mut file, id, root)?;
    let prior = {
        let mut cache = CACHE.lock();
        cache
            .iter()
            .position(|c| c.path == path)
            .and_then(|pos| cache.remove(pos))
    };
    let mut offset = header_size;
    let mut branches = Branches::default();
    // Native writes append lines. Reuse only complete prefixes of the same
    // file, checking the old boundary for truncation/rewrite before extending.
    if let Some(c) = prior {
        if c.identity == identity
            && c.header == header
            && ((size == c.size && modified == c.modified) || (size > c.size && c.newline))
            && tail(&mut file, c.size).map_err(|e| e.to_string())?.0 == c.tail
        {
            offset = c.size;
            branches = c.branches;
        }
    }
    let (digest, newline) = tail(&mut file, size).map_err(|e| e.to_string())?;
    if offset < size {
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::with_capacity(64 * 1024, (&mut file).take(size - offset));
        let mut line = Vec::new();
        const MAX_LINE: u64 = 64 * 1024 * 1024;
        while offset < size {
            line.clear();
            let n = (&mut reader)
                .take(MAX_LINE + 1)
                .read_until(b'\n', &mut line)
                .map_err(|e| format!("Read Pi session: {e}"))? as u64;
            if n == 0 || n > MAX_LINE {
                return Err("Truncated or oversized Pi session record.".into());
            }
            offset += n;
            branches.append(&line)?;
        }
    }
    let goal = branches.leaf.as_ref().map(|c| c.goal.clone());
    let mut cache = CACHE.lock();
    cache.retain(|c| c.path != path);
    while cache.len() >= 4 {
        cache.pop_front();
    }
    cache.push_back(Cached {
        path: path.to_owned(),
        identity,
        modified,
        size,
        header,
        tail: digest,
        newline,
        branches,
    });
    Ok(goal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::test_support::Scratch;
    use std::io::Write;

    fn full(id: &str, parent: Option<&str>, text: &str) -> Value {
        json!({
            "type":"custom", "id":id, "parentId":parent, "customType":"goal-state",
            "data":{"goal":{
                "id":"g", "text":text, "status":"active", "startedAt":1, "updatedAt":2,
                "iteration":1,"tokensUsed":10,"timeUsedSeconds":0,"baselineTokens":0
            }}
        })
    }

    fn compact(id: &str, parent: &str, source: &str) -> Value {
        let mut entry = full(id, Some(parent), "");
        entry["data"]["goal"]
            .as_object_mut()
            .unwrap()
            .remove("text");
        entry["data"]["objectiveEntryId"] = json!(source);
        entry["data"]["goal"]["iteration"] = json!(7);
        entry
    }

    fn append(b: &mut Branches, entry: Value) -> Option<PiGoalState> {
        b.append(&serde_json::to_vec(&entry).unwrap()).unwrap();
        b.leaf.as_ref().map(|c| c.goal.clone())
    }

    #[test]
    fn active_branch_resolves_only_uninterrupted_objective_chains() {
        let mut b = Branches::default();
        append(&mut b, full("a", None, "目标 🧭"));
        append(&mut b, compact("b", "a", "a"));
        append(&mut b, full("c", Some("a"), "other"));
        append(&mut b, json!({"type":"compaction","id":"d","parentId":"b"}));
        let mut entry = compact("e", "d", "a");
        entry["data"]["goal"]["waiting"] = json!({"reason":"wait","resumeAt":42});
        entry["data"]["goal"]["automaticModelTurns"] = json!(5);
        let goal = append(&mut b, entry).unwrap();
        assert_eq!(goal.text, "目标 🧭");
        assert_eq!(goal.iteration, 7.0);
        assert!(goal.waiting);
        let value = serde_json::to_value(goal).unwrap();
        assert_eq!(value["automaticModelTurns"], 5);
        assert_eq!(value.get("tokenBudget"), Some(&Value::Null));
        assert_eq!(value.get("safetyPauseCause"), Some(&Value::Null));
        assert!(append(&mut b, compact("f", "e", "c")).is_none());
        assert!(append(&mut b, compact("g", "c", "a")).is_none());
        let mut wrong = compact("h", "a", "a");
        wrong["data"]["goal"]["id"] = json!("wrong");
        assert!(append(&mut b, wrong).is_none());
        assert!(b.append(br#"{"type":"message","id":"a"}"#).is_err());
    }

    #[test]
    fn only_one_unfinished_legacy_goal_and_never_after_a_canonical_clear() {
        let mut b = Branches::default();
        let mut old = full("a", None, "old");
        old["customType"] = json!("goals-state");
        let goal = old["data"]["goal"].clone();
        old["data"] = json!({"goals":[goal]});
        assert_eq!(append(&mut b, old.clone()).unwrap().text, "old");
        let mut clear = full("b", Some("a"), "");
        clear["data"]["goal"] = Value::Null;
        assert!(append(&mut b, clear).is_none());
        old["id"] = json!("c");
        old["parentId"] = json!("b");
        assert!(append(&mut b, old.clone()).is_none());
        old["id"] = json!("d");
        old["parentId"] = json!("a");
        old["data"] = json!({"goals":[goal,goal]});
        assert!(append(&mut b, old).is_none());
        assert!(append(&mut b, compact("e", "a", "a")).is_none());
    }

    #[test]
    fn clear_and_complete_are_barriers_and_invalid_data_never_revives_a_goal() {
        let mut b = Branches::default();
        append(&mut b, full("a", None, "first"));
        let mut done = full("b", Some("a"), "first");
        done["data"]["goal"]["status"] = json!("complete");
        assert_eq!(append(&mut b, done).unwrap().status, "complete");
        assert!(append(&mut b, compact("c", "b", "a")).is_none());
        let mut clear = full("d", Some("a"), "");
        clear["data"]["goal"] = Value::Null;
        assert!(append(&mut b, clear).is_none());
        assert!(append(&mut b, compact("e", "d", "a")).is_none());
        let mut invalid = full("f", Some("a"), "bad");
        invalid["data"]["queue"] = json!([]);
        assert!(append(&mut b, invalid).is_none());
        let mut paused = full("g", Some("a"), "again");
        paused["data"]["goal"]["status"] = json!("paused");
        paused["data"]["goal"]["waiting"] = json!({"reason":"old"});
        paused["data"]["goal"]["safetyPauseCause"] = json!("no_progress");
        let goal = append(&mut b, paused).unwrap();
        assert!(!goal.waiting);
        assert_eq!(goal.safety_pause_cause.as_deref(), Some("no_progress"));
    }

    #[test]
    fn exact_binding_precedes_unique_unindexed_candidate_and_header_is_always_checked() {
        let scratch = Scratch::new();
        let db = Db::open_at(&scratch.path("db")).unwrap();
        let workspace = scratch.path("工作区");
        fs::create_dir(&workspace).unwrap();
        let ws = workspace.to_str().unwrap();
        let agent = scratch.path("agent");
        assert!(authorize(&db, ws, &agent).is_err());
        db.0.lock()
            .execute(
                "INSERT INTO workspaces(id,path,name) VALUES ('w',?1,'Pi')",
                [ws],
            )
            .unwrap();
        let root = authorize(&db, ws, &agent).unwrap();
        let dir = session_dir(&agent, &root).unwrap();
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("timestamp_sid.jsonl");
        let lookup = |id| session_path(&db, ws, id, &agent, &root);
        assert!(lookup("../sid").is_err());
        assert_eq!(lookup("sid").unwrap_err(), NOT_INDEXED);
        let header = json!({"type":"session","id":"sid","cwd":root});
        fs::write(&path, format!("{header}\n{}\n", full("a", None, "test"))).unwrap();
        assert_eq!(lookup("sid").unwrap(), path);
        assert!(lookup("si").is_err());
        let other = dir.join("other_sid.jsonl");
        fs::write(&other, "").unwrap();
        assert!(lookup("sid").is_err());
        db.0.lock()
            .execute(
                "INSERT INTO sessions(engine,session_id,workspace_path,file_path,file_size,file_mtime_ms)
                 VALUES ('pi','sid',?1,?2,0,0)",
                [ws, path.to_str().unwrap()],
            )
            .unwrap();
        assert_eq!(lookup("sid").unwrap(), path);
        assert!(session_path(&db, "unrelated", "sid", &agent, &root).is_err());
        assert_eq!(
            read_session(&path, "sid", &root).unwrap().unwrap().text,
            "test"
        );
        assert!(read_session(&path, "bad", &root).is_err());
        assert!(read_session(&path, "sid", &agent).is_err());
        #[cfg(unix)]
        {
            let alias = scratch.path("alias");
            std::os::unix::fs::symlink(&root, &alias).unwrap();
            let alias = alias.to_str().unwrap();
            db.0.lock()
                .execute(
                    "INSERT INTO workspaces(id,path,name) VALUES ('alias',?1,'Pi')",
                    [alias],
                )
                .unwrap();
            assert!(authorize(&db, alias, &agent).is_err());
            workspace_extensions::save_pi(&db, "alias", alias, true).unwrap();
            assert_eq!(authorize(&db, alias, &agent).unwrap(), root);
            assert_eq!(
                session_path(&db, alias, "sid", &agent, &root).unwrap(),
                path
            );
        }
        db.0.lock()
            .execute(
                "UPDATE sessions SET file_path=?1",
                [scratch.path("outside.jsonl").to_str().unwrap()],
            )
            .unwrap();
        assert!(lookup("sid").is_err());
        db.0.lock()
            .execute(r#"UPDATE workspaces SET meta='{"wsl":{}}'"#, [])
            .unwrap();
        assert!(authorize(&db, ws, &agent).is_err());
    }

    #[test]
    fn cached_session_handles_append_partial_line_fork_and_rewrite_without_writes() {
        let scratch = Scratch::new();
        let path = scratch.path("file.jsonl");
        let root = &scratch.0;
        let header = json!({"type":"session","id":"sid","cwd":root});
        let original = format!("{header}\n{}\n", full("a", None, "original"));
        fs::write(&path, &original).unwrap();
        let read = || read_session(&path, "sid", root).unwrap().unwrap();
        assert_eq!(read().text, "original");
        let add = |s: &str| {
            OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap()
                .write_all(s.as_bytes())
                .unwrap()
        };
        add(&format!("{}\n", compact("b", "a", "a")));
        assert_eq!(read().iteration, 7.0);
        let branch = full("c", Some("a"), "new").to_string();
        add(&branch[..5]);
        assert_eq!(read().text, "original");
        add(&branch[5..]);
        assert_eq!(read().text, "new");
        assert!(fs::read_to_string(&path).unwrap().ends_with(&branch));
        fs::write(&path, original.replace("original", "rewritten")).unwrap();
        assert_eq!(read().text, "rewritten");
    }

    #[test]
    fn limits_default_null_cas_and_preservation() {
        let scratch = Scratch::new();
        let agent = scratch.path("agent");
        let path = agent.join(SETTINGS);
        let get = || parse_limits(read_settings(&agent).unwrap().as_deref()).unwrap();
        let defaults = get();
        assert_eq!(
            (defaults.automatic_turns, defaults.no_progress_turns),
            (Some(25), Some(3))
        );
        assert!(!agent.exists());
        let first = save_limits(&agent, None, Some(9), &defaults.revision).unwrap();
        assert_eq!(first.revision, get().revision);
        assert_eq!(get().automatic_turns, None);
        assert!(!fs::read_to_string(&path).unwrap().contains("rpc"));
        let raw = r#"{"rpc":{"enabled":false},"unknown":12345678901234567890123,"continuationLimits":{"extra":true,"automaticTurns":null}}"#;
        fs::write(&path, raw).unwrap();
        assert_eq!(
            save_limits(&agent, Some(1), None, &first.revision).unwrap_err(),
            CHANGED
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), raw);
        let revision = get().revision;
        for bad in [0, MAX_SAFE + 1] {
            assert!(save_limits(&agent, None, Some(bad), &revision).is_err());
        }
        let result = save_limits(&agent, Some(2), None, &revision).unwrap();
        assert_eq!(
            (result.automatic_turns, result.no_progress_turns),
            (Some(2), None)
        );
        let saved = fs::read_to_string(&path).unwrap();
        assert!(saved.contains("12345678901234567890123"));
        assert!(saved.contains(r#""extra":true"#));
        assert!(saved.contains(r#""rpc":{"enabled":false}"#));
        assert!(saved.contains(r#""noProgressTurns":null"#));
    }

    #[test]
    fn invalid_documents_and_links_fail_closed() {
        for bad in [
            "null",
            "{",
            r#"{"rpc":{"enabled":1}}"#,
            r#"{"completionSummary":null}"#,
            r#"{"retryUsageLimits":null}"#,
            r#"{"defaultWaitDelayMs":9999}"#,
            r#"{"continuationLimits":null}"#,
            r#"{"continuationLimits":{"automaticTurns":0}}"#,
            r#"{"continuationLimits":{"noProgressTurns":1.5}}"#,
            r#"{"continuationLimits":{"automaticTurns":9007199254740992}}"#,
        ] {
            assert!(parse_limits(Some(bad)).is_err(), "{bad}");
        }
        let scratch = Scratch::new();
        let other = scratch.path("other");
        fs::write(&other, "{}").unwrap();
        fs::hard_link(&other, scratch.path(SETTINGS)).unwrap();
        assert!(read_settings(&scratch.0).is_err());
        assert!(save_limits(
            &scratch.0,
            None,
            None,
            &parse_limits(Some("{}")).unwrap().revision
        )
        .is_err());
        assert_eq!(fs::read_to_string(other).unwrap(), "{}");
        #[cfg(unix)]
        {
            let link = scratch.path("link");
            std::os::unix::fs::symlink(&scratch.0, &link).unwrap();
            assert!(directory_exists(&link).is_err());
        }
    }
}
