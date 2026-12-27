//! Desktop-only Pi compaction settings. Match the CLI's non-interactive
//! startup, without loading extensions, models, auth, or project code.
use crate::{db::Db, workspace_extensions, AppState};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const CHANGED: &str = "Pi settings changed; reload before saving.";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiCompactionSnapshot {
    pub enabled: bool,
    pub reserve_tokens: u64,
    pub model: Option<String>,
    pub enabled_scope: &'static str,
    pub reserve_scope: &'static str,
    pub revision: String,
}

struct Patch {
    enabled: Option<bool>,
    reserve_tokens: Option<u64>,
    revision: String,
}

#[tauri::command]
pub async fn pi_compaction_read(
    state: tauri::State<'_, AppState>,
    workspace_path: String,
    model: Option<String>,
) -> Result<PiCompactionSnapshot, String> {
    run(Arc::clone(&state.db), workspace_path, model, None).await
}

#[tauri::command]
pub async fn pi_compaction_write(
    state: tauri::State<'_, AppState>,
    workspace_path: String,
    model: Option<String>,
    enabled: Option<bool>,
    reserve_tokens: Option<u64>,
    revision: String,
) -> Result<PiCompactionSnapshot, String> {
    let patch = Patch {
        enabled,
        reserve_tokens,
        revision,
    };
    run(Arc::clone(&state.db), workspace_path, model, Some(patch)).await
}

async fn run(
    db: Arc<Db>,
    workspace: String,
    model: Option<String>,
    patch: Option<Patch>,
) -> Result<PiCompactionSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let agent = super::pi_family_auth::agent_dir("pi")?;
        access(&db, &workspace, &agent, model.as_deref(), patch)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn access(
    db: &Db,
    workspace: &str,
    agent: &Path,
    model: Option<&str>,
    patch: Option<Patch>,
) -> Result<PiCompactionSnapshot, String> {
    // Do not stat a caller-supplied path before checking its exact registration.
    if workspace_extensions::wsl_share(workspace)
        || !db.local_workspace_paths()?.iter().any(|p| p == workspace)
    {
        return Err("Pi settings require a registered local workspace (not WSL).".into());
    }
    let root = Path::new(workspace);
    if !directory_exists(root)? {
        return Err("Pi workspace is missing.".into());
    }
    let approved = workspace_extensions::trusted_pi_root(db, workspace, None)?.is_some();
    let cwd = dunce::canonicalize(root).map_err(|e| e.to_string())?;
    let project_dir = cwd.join(".pi");
    if same_path(agent, &project_dir) {
        return Err("Pi global and project settings must be separate.".into());
    }
    if model.is_some_and(|m| !valid_model(m)) {
        return Err("Expected a Pi provider/modelId.".into());
    }
    if let Some(change) = &patch {
        if change.enabled.is_none() && change.reserve_tokens.is_none() {
            return Err("No Pi compaction fields supplied.".into());
        }
        if change.reserve_tokens.is_some_and(|n| n > MAX_SAFE_INTEGER) {
            return Err("Pi reserveTokens exceeds the safe integer range.".into());
        }
        if !directory_exists(agent)? {
            fs::create_dir_all(agent).map_err(|e| format!("Create Pi agent directory: {e}"))?;
        }
    }

    // One lock order for reads and writes. Keep project and trust decisions
    // stable until the global compare-and-replace finishes.
    let global = Document::load(agent, "settings.json", patch.is_some())?;
    let mut trust = None;
    let trusted = if approved {
        true // --approve takes precedence over Pi's trust.json.
    } else {
        let store = Document::load(agent, "trust.json", patch.is_some())?;
        let decision = trust_decision(&store.value, &cwd)?;
        trust = Some(store);
        decision.unwrap_or_else(|| global.value["defaultProjectTrust"] == "always")
    };
    let project = if trusted {
        Document::load(&project_dir, "settings.json", patch.is_some())?
    } else {
        Document::missing()
    };
    let current = snapshot(&global, &project, &cwd, trusted, model)?;
    let Some(change) = patch else {
        return Ok(current);
    };
    if current.revision != change.revision {
        return Err(CHANGED.into());
    }
    if (change.enabled.is_some() && current.enabled_scope == "project")
        || (change.reserve_tokens.is_some() && current.reserve_scope.starts_with("project"))
    {
        return Err("Project-controlled Pi compaction settings are read-only.".into());
    }

    let mut next = global.text.as_deref().unwrap_or("{}").to_owned();
    if let Some(enabled) = change.enabled {
        set_field(&mut next, &["compaction", "enabled"], json!(enabled))?;
    }
    if let Some(tokens) = change.reserve_tokens {
        let key = current.model.as_deref().ok_or("Select a Pi model first.")?;
        set_field(
            &mut next,
            &["compaction", "modelOverrides", key, "reserveTokens"],
            json!(tokens),
        )?;
    }
    let updated = Document::parse(next, "settings.json")?;
    let result = snapshot(&updated, &project, &cwd, trusted, model)?;

    // Detect non-cooperating editors, vanished locks and newly created files
    // as well as revisions that were already stale on entry.
    if let Some(store) = &trust {
        store.check(agent, "trust.json")?;
    }
    if trusted {
        project.check(&project_dir, "settings.json")?;
    }
    global.check(agent, "settings.json")?;
    let target = agent.join("settings.json");
    if metadata(&target)?.is_some_and(|m| m.permissions().readonly()) {
        return Err("Pi settings.json is read-only.".into());
    }
    crate::settings::atomic_replace(&target, updated.text.as_deref().ok_or(CHANGED)?)?;
    Ok(result)
}

fn valid_model(key: &str) -> bool {
    key.split_once('/').is_some_and(|(provider, id)| {
        !provider.is_empty()
            && !id.is_empty()
            && provider.trim() == provider
            && id.trim() == id
            && !key.chars().any(char::is_control)
    })
}

fn snapshot(
    global: &Document,
    project: &Document,
    cwd: &Path,
    trusted: bool,
    model: Option<&str>,
) -> Result<PiCompactionSnapshot, String> {
    let merged = |key: &str| project.value.get(key).or_else(|| global.value.get(key));
    let model = model.map(str::to_owned).or_else(|| {
        let provider = merged("defaultProvider")?.as_str()?;
        let id = merged("defaultModel")?.as_str()?;
        let key = format!("{provider}/{id}");
        (!provider.contains('/') && valid_model(&key)).then_some(key)
    });
    // Pi deep-merges objects first, then looks up the per-model field.
    // Other overrides (including keepRecentTokens on this model) don't count.
    let base = object_field(&global.value, "compaction")?;
    let local = object_field(&project.value, "compaction")?;
    let global_override = model_reserve(base, model.as_deref())?;
    let project_override = model_reserve(local, model.as_deref())?;
    let enabled_scope = if local.get("enabled").is_some() {
        "project"
    } else {
        "global"
    };
    let enabled = match local.get("enabled").or_else(|| base.get("enabled")) {
        Some(v) => v.as_bool().ok_or("Invalid Pi compaction.enabled.")?,
        None => true,
    };
    let reserve_scope = if project_override.is_some() {
        "projectModel"
    } else if global_override.is_some() {
        "globalModel"
    } else if local.get("reserveTokens").is_some() {
        "project"
    } else {
        "global"
    };
    // The CLI validates the ordinary setting even with a model override.
    let ordinary = local
        .get("reserveTokens")
        .or_else(|| base.get("reserveTokens"));
    let ordinary = tokens(ordinary)?.unwrap_or(16384);
    let reserve_tokens = tokens(project_override.or(global_override))?.unwrap_or(ordinary);
    let mut digest = Sha256::new();
    for part in [
        cwd.to_str(),
        model.as_deref(),
        global.text.as_deref(),
        project.text.as_deref(),
    ] {
        let bytes = part.unwrap_or_default().as_bytes();
        digest.update((bytes.len() as u64).to_le_bytes());
        digest.update(bytes);
    }
    digest.update([trusted as u8]);
    Ok(PiCompactionSnapshot {
        enabled,
        reserve_tokens,
        model,
        enabled_scope,
        reserve_scope,
        revision: format!("{:x}", digest.finalize()),
    })
}

fn object_field<'a>(parent: &'a Value, key: &str) -> Result<&'a Value, String> {
    match parent.get(key) {
        Some(v) if !v.is_object() => Err("Invalid Pi compaction object.".into()),
        Some(v) => Ok(v),
        None => Ok(&Value::Null),
    }
}

fn model_reserve<'a>(section: &'a Value, model: Option<&str>) -> Result<Option<&'a Value>, String> {
    let Some(key) = model else {
        return Ok(None);
    };
    let overrides = object_field(section, "modelOverrides")?;
    Ok(object_field(overrides, key)?.get("reserveTokens"))
}

fn tokens(value: Option<&Value>) -> Result<Option<u64>, String> {
    value
        .map(|v| {
            v.as_f64()
                .filter(|n| *n >= 0.0 && *n <= MAX_SAFE_INTEGER as f64 && n.fract() == 0.0)
                .map(|n| n as u64)
                .ok_or_else(|| "Invalid Pi compaction reserveTokens.".to_owned())
        })
        .transpose()
}

// Edit only the requested JSON leaf. Borrowed raw subtrees retain the BOM,
// whitespace, key order and exact numeric precision of unrelated settings.
fn set_field(text: &mut String, path: &[&str], mut value: Value) -> Result<(), String> {
    use serde_json::value::RawValue;
    use std::collections::HashMap;

    let mut raw = text.strip_prefix('\u{feff}').unwrap_or(text).trim();
    for (i, key) in path.iter().enumerate() {
        let fields: HashMap<String, &RawValue> =
            serde_json::from_str(raw).map_err(|_| "Invalid Pi compaction object.")?;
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

fn same_path(a: &Path, b: &Path) -> bool {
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

fn trust_decision(store: &Value, cwd: &Path) -> Result<Option<bool>, String> {
    let entries = store.as_object().ok_or("Invalid Pi trust.json.")?;
    if entries.values().any(|v| !v.is_boolean() && !v.is_null()) {
        return Err("Invalid Pi trust.json decision.".into());
    }
    // Trust keys are data, never paths to stat. Nearest boolean wins; null
    // inherits from the parent. "ask" is unapproved for non-interactive RPC.
    Ok(cwd.ancestors().find_map(|dir| {
        entries
            .iter()
            .find_map(|(key, value)| value.as_bool().filter(|_| same_path(Path::new(key), dir)))
    }))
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
        Ok(meta) if linked(&meta) => Err("Pi settings cannot use links.".into()),
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Check Pi settings: {e}")),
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
        return Err("Pi settings require a local drive.".into());
    }
    for path in dir.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if !path.is_absolute() {
            continue; // Windows drive prefix without its root separator.
        }
        match metadata(path)? {
            Some(meta) if meta.is_dir() => (),
            Some(_) => return Err("Expected a Pi settings directory.".into()),
            None => return Ok(false),
        }
    }
    Ok(true)
}

fn single_link(file: &File) -> Result<bool, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(file.metadata().map_err(|e| e.to_string())?.nlink() == 1)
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
        Ok(info.nNumberOfLinks == 1)
    }
}

fn read_text(dir: &Path, name: &str) -> Result<Option<String>, String> {
    if !directory_exists(dir)? {
        return Ok(None);
    }
    let path = dir.join(name);
    let Some(meta) = metadata(&path)? else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Err(format!("Pi {name} is not a regular file."));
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
        .map_err(|e| format!("Open Pi {name}: {e}"))?;
    let opened = file.metadata().map_err(|e| e.to_string())?;
    if !opened.is_file() || linked(&opened) || !single_link(&file)? || !directory_exists(dir)? {
        return Err(format!("Unsafe Pi {name} file."));
    }
    let mut text = String::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|e| format!("Read Pi {name}: {e}"))?;
    Ok(Some(text))
}

struct Document {
    text: Option<String>,
    value: Value,
    lock: Option<PiLock>,
}

impl Document {
    fn missing() -> Self {
        Self {
            text: None,
            value: json!({}),
            lock: None,
        }
    }

    fn parse(text: String, name: &str) -> Result<Self, String> {
        if text.len() > MAX_BYTES {
            return Err(format!("Pi {name} is too large."));
        }
        let value: Value = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text))
            .map_err(|e| format!("Invalid Pi {name}: {e}"))?;
        if !value.is_object() {
            return Err(format!("Invalid Pi {name}: expected an object."));
        }
        Ok(Self {
            text: Some(text),
            value,
            lock: None,
        })
    }

    fn load(dir: &Path, name: &str, writing: bool) -> Result<Self, String> {
        if !directory_exists(dir)? {
            return Ok(Self::missing());
        }
        let meta = metadata(&dir.join(name))?;
        if meta.is_none() && !writing {
            return Ok(Self::missing());
        }
        let lock = PiLock::acquire(dir.join(format!("{name}.lock")))?;
        let mut document = match read_text(dir, name)? {
            Some(text) => Self::parse(text, name)?,
            None => Self::missing(),
        };
        document.lock = Some(lock);
        Ok(document)
    }

    fn check(&self, dir: &Path, name: &str) -> Result<(), String> {
        if read_text(dir, name)? != self.text || self.lock.as_ref().is_some_and(|l| !l.owned()) {
            return Err(CHANGED.into());
        }
        Ok(())
    }
}

// FileSettingsStorage and ProjectTrustStore both use proper-lockfile with
// realpath:false, mkdir and ten attempts 20 ms apart. Never recursively
// remove a lock or guess a foreign lock is abandoned. Pi can reap stale locks
// after 10s; abandon our own transaction before then if I/O stalls.
struct PiLock {
    path: PathBuf,
    modified: SystemTime,
}

impl PiLock {
    fn acquire(path: PathBuf) -> Result<Self, String> {
        for attempt in 0..10 {
            match fs::create_dir(&path) {
                Ok(()) => {
                    let modified = fs::symlink_metadata(&path)
                        .and_then(|m| m.modified())
                        .map_err(|e| format!("Check Pi settings lock: {e}"))?;
                    return Ok(Self { path, modified });
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                    if metadata(&path)?.is_some_and(|m| !m.is_dir()) {
                        return Err("Invalid Pi settings lock.".into());
                    }
                    if attempt < 9 {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                }
                Err(e) => return Err(format!("Lock Pi settings: {e}")),
            }
        }
        Err("Pi settings are locked. Try again later.".into())
    }

    fn owned(&self) -> bool {
        self.modified.elapsed().unwrap_or_default() < Duration::from_secs(9)
            && fs::symlink_metadata(&self.path).is_ok_and(|m| {
                m.is_dir() && !linked(&m) && m.modified().ok() == Some(self.modified)
            })
    }
}

impl Drop for PiLock {
    fn drop(&mut self) {
        if self.owned() {
            if let Err(e) = fs::remove_dir(&self.path) {
                eprintln!("Release Pi settings lock: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::test_support::{create_dir_link, Scratch};

    struct Fixture {
        db: Db,
        agent: PathBuf,
        workspace: String,
        scratch: Scratch,
    }

    impl Fixture {
        fn new() -> Self {
            let scratch = Scratch::new();
            let db = Db::open_at(&scratch.path("app.db")).unwrap();
            let workspace = scratch
                .path("工作区")
                .into_os_string()
                .into_string()
                .unwrap();
            fs::create_dir(&workspace).unwrap();
            db.0.lock()
                .execute(
                    "INSERT INTO workspaces(id,path,name) VALUES ('pi',?1,'Pi')",
                    [&workspace],
                )
                .unwrap();
            Self {
                db,
                agent: scratch.path("agent"),
                workspace,
                scratch,
            }
        }

        fn global(&self) -> PathBuf {
            self.agent.join("settings.json")
        }

        fn project(&self) -> PathBuf {
            Path::new(&self.workspace).join(".pi/settings.json")
        }

        fn put(&self, path: &Path, text: &str) {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }

        fn read(&self, model: Option<&str>) -> Result<PiCompactionSnapshot, String> {
            access(&self.db, &self.workspace, &self.agent, model, None)
        }

        fn save(
            &self,
            old: &PiCompactionSnapshot,
            enabled: Option<bool>,
            reserve_tokens: Option<u64>,
        ) -> Result<PiCompactionSnapshot, String> {
            let patch = Patch {
                revision: old.revision.clone(),
                enabled,
                reserve_tokens,
            };
            access(
                &self.db,
                &self.workspace,
                &self.agent,
                old.model.as_deref(),
                Some(patch),
            )
        }
    }

    #[test]
    fn defaults_and_first_write_are_scoped_and_compare_and_swap() {
        let f = Fixture::new();
        let old = f.read(None).unwrap();
        assert_eq!(
            serde_json::to_value(&old).unwrap(),
            json!({"enabled":true, "reserveTokens":16384, "model":null,
                "enabledScope":"global", "reserveScope":"global", "revision":old.revision})
        );
        assert!(!f.agent.exists());
        assert!(f.save(&old, None, Some(0)).is_err());
        assert!(f.save(&old, None, None).is_err());
        assert!(!f.global().exists());
        let next = f.save(&old, Some(false), None).unwrap();
        assert!(!next.enabled);
        assert_eq!(next.revision, f.read(None).unwrap().revision);
        assert_eq!(f.save(&old, Some(true), None).unwrap_err(), CHANGED);
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(f.global()).unwrap()).unwrap(),
            json!({"compaction":{"enabled":false}})
        );
        assert!(!f.project().parent().unwrap().exists());
    }

    #[test]
    fn only_trusted_cwd_settings_apply_and_nearest_trust_wins() {
        let f = Fixture::new();
        let trust = f.agent.join("trust.json");
        f.put(&f.scratch.path(".pi/settings.json"), "not a settings file");
        f.put(&f.project(), r#"{"compaction":{"enabled":false}}"#);
        assert!(f.read(None).unwrap().enabled);
        f.put(&f.global(), r#"{"defaultProjectTrust":"always"}"#);
        assert!(!f.read(None).unwrap().enabled);
        let mut entries = json!({});
        entries[f.scratch.0.to_str().unwrap()] = json!(true);
        entries[f.workspace.as_str()] = json!(false);
        f.put(&trust, &entries.to_string());
        assert!(f.read(None).unwrap().enabled);
        entries[f.workspace.as_str()] = Value::Null;
        f.put(&trust, &entries.to_string());
        assert!(!f.read(None).unwrap().enabled);
        f.put(&trust, r#"{"invalid":1}"#);
        assert!(f.read(None).is_err());
        assert!(workspace_extensions::save_pi(&f.db, "pi", &f.workspace, true).unwrap());
        assert_eq!(f.read(None).unwrap().enabled_scope, "project");
        assert_eq!(fs::read_to_string(trust).unwrap(), r#"{"invalid":1}"#);
    }

    #[test]
    fn deep_merge_and_project_locks_apply_per_field_not_per_section() {
        let f = Fixture::new();
        f.put(
            &f.global(),
            r#"{"defaultProvider":"p","defaultModel":"x","defaultProjectTrust":"always",
                "compaction":{"modelOverrides":{"p/a/b":{"reserveTokens":99,"extra":true}}}}"#,
        );
        let local = r#"{"defaultModel":"a/b","compaction":{"enabled":false,"reserveTokens":22,
            "modelOverrides":{"p/a/b":{"keepRecentTokens":42},"p/c":{"reserveTokens":11}}}}"#;
        f.put(&f.project(), local);
        let old = f.read(None).unwrap();
        assert_eq!(old.model.as_deref(), Some("p/a/b"));
        assert_eq!(old.reserve_scope, "globalModel");
        assert_eq!(old.reserve_tokens, 99);
        assert_eq!(old.enabled_scope, "project");
        assert!(f.save(&old, Some(true), Some(10)).is_err());
        let next = f.save(&old, None, Some(0)).unwrap();
        assert_eq!(next.reserve_tokens, 0);
        assert_eq!(next.revision, f.read(None).unwrap().revision);
        let saved: Value = serde_json::from_slice(&fs::read(f.global()).unwrap()).unwrap();
        assert_eq!(
            saved["compaction"]["modelOverrides"]["p/a/b"]["extra"],
            true
        );
        for (id, scope, amount) in [("p/c", "projectModel", 11), ("p/x", "project", 22)] {
            let selected = f.read(Some(id)).unwrap();
            assert_eq!(selected.reserve_scope, scope);
            assert_eq!(selected.reserve_tokens, amount);
            assert!(f.save(&selected, None, Some(1)).is_err());
        }
        assert_eq!(fs::read_to_string(f.project()).unwrap(), local);
    }

    #[test]
    fn edits_preserve_unrelated_raw_json_and_do_not_return_private_data() {
        let f = Fixture::new();
        let unrelated = r#""unrelated": [ 1234567890123456789012345, "private" ]"#;
        f.put(
            &f.global(),
            &format!("\u{feff}{{{unrelated},\"compaction\":{{\"reserveTokens\":300}}}}\n"),
        );
        let old = f.read(Some("p/a/b")).unwrap();
        assert_eq!(old.reserve_tokens, 300);
        assert!(f.save(&old, None, Some(MAX_SAFE_INTEGER + 1)).is_err());
        let next = f.save(&old, Some(false), Some(MAX_SAFE_INTEGER)).unwrap();
        assert!(!serde_json::to_string(&next).unwrap().contains("private"));
        assert_eq!(next.reserve_scope, "globalModel");
        assert_eq!(next.reserve_tokens, MAX_SAFE_INTEGER);
        let saved = fs::read_to_string(f.global()).unwrap();
        assert!(saved.contains(unrelated));
        assert!(saved.starts_with('\u{feff}'));
        assert_eq!(f.read(Some("p/d")).unwrap().reserve_tokens, 300);
        assert!(!f.agent.join("settings.json.lock").exists());
        assert!(!f.agent.join("trust.json.lock").exists());
    }

    #[test]
    fn revisions_cover_the_selected_model_and_both_settings_files() {
        let f = Fixture::new();
        f.put(&f.global(), r#"{"defaultProjectTrust":"always"}"#);
        let mut old = f.read(Some("p/a")).unwrap();
        old.model = Some("p/b".into());
        assert_eq!(f.save(&old, None, Some(1)).unwrap_err(), CHANGED);
        old.model = Some("p/a".into());
        f.put(&f.project(), r#"{"defaultModel":"new"}"#);
        assert_eq!(f.save(&old, Some(false), None).unwrap_err(), CHANGED);
        let fresh = f.read(Some("p/a")).unwrap();
        f.put(&f.global(), r#"{"defaultProjectTrust":"always","extra":5}"#);
        assert_eq!(f.save(&fresh, Some(false), None).unwrap_err(), CHANGED);
    }

    #[test]
    fn concurrent_first_writes_from_one_revision_cannot_both_commit() {
        let f = Fixture::new();
        let old = f.read(Some("p/a")).unwrap();
        std::thread::scope(|scope| {
            let a = scope.spawn(|| f.save(&old, Some(false), None));
            let b = scope.spawn(|| f.save(&old, None, Some(17)));
            let outcomes = [a.join().unwrap(), b.join().unwrap()];
            assert_eq!(outcomes.iter().filter(|r| r.is_ok()).count(), 1);
            let winner = outcomes.into_iter().find_map(Result::ok).unwrap();
            assert_eq!(winner.revision, f.read(Some("p/a")).unwrap().revision);
        });
    }

    #[test]
    fn invalid_files_and_foreign_locks_are_not_overwritten_or_removed() {
        let f = Fixture::new();
        let old = f.read(Some("p/a")).unwrap();
        for text in [
            "not JSON",
            "[]",
            r#"{"compaction":null}"#,
            r#"{"compaction":{"reserveTokens":-1}}"#,
            r#"{"compaction":{"modelOverrides":{"p/a":{"reserveTokens":1.5}}}}"#,
            r#"{"compaction":{"modelOverrides":{"p/a":"bad"}}}"#,
        ] {
            f.put(&f.global(), text);
            assert!(f.read(Some("p/a")).is_err(), "{text}");
            assert!(f.save(&old, Some(false), None).is_err());
            assert_eq!(fs::read_to_string(f.global()).unwrap(), text);
        }
        f.put(&f.global(), "{}");
        let lock = f.agent.join("settings.json.lock");
        fs::create_dir(&lock).unwrap();
        assert!(f
            .save(&old, Some(false), None)
            .unwrap_err()
            .contains("locked"));
        assert!(lock.is_dir());
        assert_eq!(fs::read_to_string(f.global()).unwrap(), "{}");
    }

    #[test]
    fn no_unregistered_or_remote_workspace_can_authorize_local_access() {
        let f = Fixture::new();
        let other = f.scratch.0.to_str().unwrap();
        assert!(access(&f.db, other, &f.agent, None, None).is_err());
        f.db.0
            .lock()
            .execute(r#"UPDATE workspaces SET meta='{"wsl":{}}'"#, [])
            .unwrap();
        assert!(f.read(None).is_err());
        assert!(!f.agent.exists());
    }

    #[test]
    fn rejects_linked_directories_and_hardlinked_settings() {
        let f = Fixture::new();
        let outside = f.scratch.path("outside");
        fs::create_dir(&outside).unwrap();
        assert!(create_dir_link(&f.agent, &outside));
        assert!(f.read(None).is_err());
        assert!(!outside.join("settings.json.lock").exists());

        let f = Fixture::new();
        f.put(&f.global(), r#"{"defaultProjectTrust":"always"}"#);
        assert!(create_dir_link(f.project().parent().unwrap(), &outside));
        assert!(f.read(None).is_err());
        let f = Fixture::new();
        let target = f.scratch.path("unrelated.json");
        f.put(&target, "{}");
        fs::create_dir(&f.agent).unwrap();
        fs::hard_link(&target, f.global()).unwrap();
        assert!(f.read(None).is_err());
        assert_eq!(fs::read_to_string(target).unwrap(), "{}");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_even_if_dangling() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        let old = f.read(None).unwrap();
        fs::create_dir(&f.agent).unwrap();
        let outside = f.scratch.path("unrelated.json");
        symlink(&outside, f.global()).unwrap();
        assert!(f.save(&old, Some(false), None).is_err());
        assert!(!outside.exists());
        f.put(&outside, "{}");
        assert!(f.read(None).is_err());
    }
}
