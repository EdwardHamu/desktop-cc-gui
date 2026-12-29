//! Desktop Studio: declarative data apps and separately sandboxed HTML pages.
//! Nothing is loaded from the checkout.
//! Pi has a separate request vocabulary; its catalog is not an authorization cache.
use crate::db::{remote_workspace_meta, Db};
use crate::workspace_extensions::wsl_share;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    sync::Arc,
};
use uuid::Uuid;

mod development;
mod web;
pub(crate) use development::{developer_request, studio_inventory};
pub(crate) use web::author::attach_author_session;
pub(crate) use web::collab::web_agent_request;

const MAX_APPS: usize = 16;
const MAX_ROWS: usize = 500;
const MAX_ROW_BYTES: usize = 512 * 1024;
const MAX_LOGS: usize = 50;

const WORKSPACE: &str = "studio_invalid_workspace";
const REQUEST: &str = "studio_invalid_request";
const SPEC: &str = "studio_invalid_spec";
const VALUES: &str = "studio_invalid_values";
const INCOMPATIBLE: &str = "studio_incompatible_fields";
const CONFLICT: &str = "studio_conflict";
const MISSING: &str = "studio_not_found";
const DISABLED: &str = "studio_disabled";
const FORBIDDEN: &str = "studio_forbidden";
const LIMIT: &str = "studio_limit";
const STORAGE: &str = "studio_storage";

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Field {
    key: String,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<Vec<String>>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Spec {
    id: String,
    name: String,
    description: String,
    view: String,
    fields: Vec<Field>,
    tools: Vec<String>,
}

fn identifier(s: &str, sep: u8) -> bool {
    s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == sep)
}

fn normalize(s: &mut String, max: usize) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max {
        return false;
    }
    if trimmed.len() != s.len() {
        *s = trimmed.to_owned();
    }
    true
}

impl Spec {
    fn parse(value: Value) -> Result<Self, String> {
        // Serde also accepts positional structs and treats explicit null as
        // omitted for Option. Neither is part of the JSON document format.
        let fields = value.get("fields").and_then(Value::as_array).ok_or(SPEC)?;
        if !(1..=10).contains(&fields.len())
            || fields
                .iter()
                .any(|f| !f.is_object() || f.get("options").is_some_and(Value::is_null))
        {
            return Err(SPEC.into());
        }
        let mut spec: Spec = serde_json::from_value(value).map_err(|_| SPEC)?;
        spec.description = spec.description.trim().to_owned();
        if !(2..=40).contains(&spec.id.len())
            || !identifier(&spec.id, b'-')
            || !normalize(&mut spec.name, 60)
            || spec.description.chars().count() > 300
            || !matches!(spec.view.as_str(), "table" | "cards" | "board")
            || spec.tools.len() > 2
            || spec
                .tools
                .iter()
                .any(|t| !matches!(t.as_str(), "add" | "list"))
            || (spec.tools.len() == 2 && spec.tools[0] == spec.tools[1])
        {
            return Err(SPEC.into());
        }

        let mut keys = HashSet::new();
        let mut select = false;
        for field in &mut spec.fields {
            if field.key.len() > 32
                || !identifier(&field.key, b'_')
                || matches!(field.key.as_str(), "constructor" | "prototype")
                || !keys.insert(&field.key)
                || !normalize(&mut field.label, 40)
            {
                return Err(SPEC.into());
            }
            if let Some(options) = &mut field.options {
                select = true;
                if !(2..=12).contains(&options.len())
                    || !options.iter_mut().all(|s| normalize(s, 60))
                    || options.iter().collect::<HashSet<_>>().len() != options.len()
                {
                    return Err(SPEC.into());
                }
            }
        }
        if spec.view == "board" && !select {
            return Err(SPEC.into());
        }
        Ok(spec)
    }

    fn compatible(&self, other: &Self) -> bool {
        self.fields.len() == other.fields.len()
            && self.fields.iter().all(|f| {
                other
                    .fields
                    .iter()
                    .any(|g| g.key == f.key && g.options == f.options)
            })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    spec: Spec,
    revision: String,
    enabled: bool,
    previous: Option<Spec>,
    logs: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Row {
    id: String,
    values: BTreeMap<String, String>,
}

#[derive(Serialize)]
struct App {
    #[serde(flatten)]
    definition: Definition,
    rows: Vec<Row>,
}

impl App {
    fn add(&mut self, values: Value) -> Result<(), String> {
        let mut values: BTreeMap<String, String> =
            serde_json::from_value(values).map_err(|_| VALUES)?;
        if values.len() != self.definition.spec.fields.len() {
            return Err(VALUES.into());
        }
        for f in &self.definition.spec.fields {
            let v = values.get_mut(&f.key).ok_or(VALUES)?;
            if !normalize(v, 1000) || f.options.as_ref().is_some_and(|opts| !opts.contains(v)) {
                return Err(VALUES.into());
            }
        }
        if self.rows.len() >= MAX_ROWS {
            return Err(LIMIT.into());
        }
        self.rows.push(Row {
            id: Uuid::new_v4().to_string(),
            values,
        });
        Ok(())
    }
}

fn storage(e: rusqlite::Error) -> String {
    // Do not echo SQLite messages, submitted documents or rows to the agent.
    eprintln!(
        "[studio] database operation failed: {:?}",
        e.sqlite_error_code()
    );
    STORAGE.into()
}

pub(crate) fn registration(conn: &Connection, path: &str) -> Result<String, String> {
    let (id, meta): (String, Option<String>) = conn
        .query_row(
            "SELECT id,meta FROM workspaces WHERE path=?1 COLLATE BINARY",
            [path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(storage)?
        .ok_or(WORKSPACE)?;
    if remote_workspace_meta(meta.as_deref()) {
        return Err(WORKSPACE.into());
    }
    Ok(id)
}

pub(crate) fn local(path: &str) -> bool {
    if wsl_share(path) || path.starts_with("//") || !Path::new(path).is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        // Reject UNC and device paths before probing the filesystem.
        return matches!(Path::new(path).components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)));
    }
    #[cfg(not(windows))]
    true
}

struct Store<'a> {
    conn: &'a Connection,
    workspace: &'a str,
}

fn in_workspace(
    db: &Db,
    path: &str,
    write: bool,
    run: impl FnOnce(&Store<'_>) -> Result<Value, String>,
) -> Result<Value, String> {
    if !local(path) {
        return Err(WORKSPACE.into());
    }
    // Do not touch unregistered or remote paths. Check outside the writer
    // lock, then pin the exact same registration in the operation's snapshot.
    let workspace = registration(&db.read(), path)?;
    let root = dunce::canonicalize(path).map_err(|_| WORKSPACE)?;
    if !root.to_str().is_some_and(local) || !root.is_dir() {
        return Err(WORKSPACE.into());
    }
    let mut conn = if write { db.0.lock() } else { db.read() };
    let behavior = if write {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let tx = conn.transaction_with_behavior(behavior).map_err(storage)?;
    if registration(&tx, path)? != workspace {
        return Err(WORKSPACE.into());
    }
    let result = run(&Store {
        conn: &tx,
        workspace: &workspace,
    })?;
    tx.commit().map_err(storage)?;
    Ok(result)
}

impl Store<'_> {
    // Lazy schema: read-only catalog/list before the first apply are empty.
    // The FK follows the registration, not a path reused by a new workspace.
    fn exists(&self) -> Result<bool, String> {
        self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='plugin_studio_apps')",
            [], |r| r.get(0),
        ).map_err(storage)
    }

    fn apps(&self, id: Option<&str>, catalog: bool) -> Result<Vec<App>, String> {
        if !self.exists()? {
            return Ok(Vec::new());
        }
        // The Pi catalog need not read or deserialize any user rows.
        let mut stmt = self
            .conn
            .prepare(
                "SELECT app_id,definition,CASE WHEN ?3 THEN '[]' ELSE rows_json END
             FROM plugin_studio_apps WHERE workspace_id=?1 AND (?2 IS NULL OR app_id=?2)
             ORDER BY app_id",
            )
            .map_err(storage)?;
        let mut rows = stmt
            .query(params![self.workspace, id, catalog])
            .map_err(storage)?;
        let mut apps = Vec::new();
        while let Some(row) = rows.next().map_err(storage)? {
            let key: String = row.get(0).map_err(storage)?;
            let meta: String = row.get(1).map_err(storage)?;
            let data: String = row.get(2).map_err(storage)?;
            let definition: Definition = serde_json::from_str(&meta).map_err(|_| STORAGE)?;
            if definition.spec.id != key || apps.len() >= MAX_APPS || data.len() > MAX_ROW_BYTES {
                return Err(STORAGE.into());
            }
            apps.push(App {
                definition,
                rows: serde_json::from_str(&data).map_err(|_| STORAGE)?,
            });
        }
        Ok(apps)
    }

    fn current(&self, id: &str, revision: &str) -> Result<App, String> {
        let app = self.apps(Some(id), false)?.pop().ok_or(MISSING)?;
        if app.definition.revision != revision {
            return Err(CONFLICT.into());
        }
        Ok(app)
    }

    fn save(&self, app: &mut App, event: &str) -> Result<(), String> {
        let def = &mut app.definition;
        def.logs.insert(0, event.to_owned());
        def.logs.truncate(MAX_LOGS);
        let data = serde_json::to_string(&app.rows).map_err(|_| STORAGE)?;
        if data.len() > MAX_ROW_BYTES {
            return Err(LIMIT.into());
        }
        self.conn
            .execute(
                "INSERT INTO plugin_studio_apps(workspace_id,app_id,definition,rows_json)
             VALUES(?1,?2,?3,?4)
             ON CONFLICT(workspace_id,app_id) DO UPDATE SET
                definition=excluded.definition,rows_json=excluded.rows_json",
                params![
                    self.workspace,
                    def.spec.id,
                    serde_json::to_string(def).map_err(|_| STORAGE)?,
                    data
                ],
            )
            .map_err(storage)?;
        Ok(())
    }

    fn apply(&self, spec: Spec, revision: Value, summary: &str) -> Result<Value, String> {
        // IMMEDIATE serializes the check and save, including across separate
        // processes. Data writes always build on the latest committed rows.
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS plugin_studio_apps(
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                app_id TEXT NOT NULL,
                definition TEXT NOT NULL,
                rows_json TEXT NOT NULL,
                PRIMARY KEY(workspace_id,app_id)
             )",
            )
            .map_err(storage)?;
        let mut app = match revision {
            Value::String(token) => {
                let mut app = self.current(&spec.id, &token)?;
                let def = &mut app.definition;
                if !def.spec.compatible(&spec) {
                    return Err(INCOMPATIBLE.into());
                }
                if def.spec != spec {
                    def.previous = Some(std::mem::replace(&mut def.spec, spec));
                }
                def.enabled = true;
                def.revision = Uuid::new_v4().to_string();
                app
            }
            Value::Null => {
                if !self.apps(Some(&spec.id), false)?.is_empty() {
                    return Err(CONFLICT.into());
                }
                let count: usize = self
                    .conn
                    .query_row(
                        "SELECT count(*) FROM plugin_studio_apps WHERE workspace_id=?1",
                        [self.workspace],
                        |r| r.get(0),
                    )
                    .map_err(storage)?;
                if count >= MAX_APPS {
                    return Err(LIMIT.into());
                }
                App {
                    definition: Definition {
                        spec,
                        previous: None,
                        enabled: true,
                        revision: Uuid::new_v4().to_string(),
                        logs: Vec::new(),
                    },
                    rows: Vec::new(),
                }
            }
            _ => return Err(REQUEST.into()),
        };
        self.release(&mut app, "apply", summary)
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum DesktopRequest {
    List {},
    Check {
        spec: Value,
    },
    Apply {
        spec: Value,
        revision: Value,
    },
    Enable {
        id: String,
        revision: String,
    },
    Disable {
        id: String,
        revision: String,
    },
    Uninstall {
        id: String,
        revision: String,
    },
    Rollback {
        id: String,
        revision: String,
    },
    Add {
        id: String,
        revision: String,
        values: Value,
    },
    Remove {
        id: String,
        revision: String,
        #[serde(rename = "rowId")]
        row_id: String,
    },
}

fn desktop_request(db: &Db, workspace: &str, request: Value) -> Result<Value, String> {
    use DesktopRequest::*;
    if !request.is_object() {
        return Err(REQUEST.into());
    }
    if matches!(
        request["action"].as_str(),
        Some("webList" | "webRead" | "webSave" | "webDelete" | "webRun")
    ) {
        return web::desktop(db, workspace, request);
    }
    if request["action"] == "webCollab" {
        return web::collab::desktop(db, workspace, request);
    }
    if development::is_desktop_action(&request) {
        return development::desktop(db, workspace, request);
    }
    let request: DesktopRequest = serde_json::from_value(request).map_err(|_| REQUEST)?;
    enum Edit {
        Toggle(bool),
        Revert,
        Append(Value),
        Delete(String),
    }
    let (id, revision, edit) = match request {
        List {} => {
            return in_workspace(db, workspace, false, |store| {
                Ok(json!(store.apps(None, false)?))
            })
        }
        Check { spec } => {
            return in_workspace(db, workspace, false, |_| Ok(json!(Spec::parse(spec)?)))
        }
        Apply { spec, revision } => {
            let spec = Spec::parse(spec)?;
            return in_workspace(db, workspace, true, |store| store.apply(spec, revision, ""));
        }
        Uninstall { id, revision } => {
            return in_workspace(db, workspace, true, |store| store.uninstall(&id, &revision))
        }
        Enable { id, revision } => (id, revision, Edit::Toggle(true)),
        Disable { id, revision } => (id, revision, Edit::Toggle(false)),
        Rollback { id, revision } => (id, revision, Edit::Revert),
        Add {
            id,
            revision,
            values,
        } => (id, revision, Edit::Append(values)),
        Remove {
            id,
            revision,
            row_id,
        } => (id, revision, Edit::Delete(row_id)),
    };
    in_workspace(db, workspace, true, |store| {
        let mut app = store.current(&id, &revision)?;
        let event = match edit {
            Edit::Append(_) | Edit::Delete(_) if !app.definition.enabled => {
                return Err(DISABLED.into())
            }
            Edit::Append(values) => {
                app.add(values)?;
                "add"
            }
            Edit::Delete(row_id) => {
                let index = app
                    .rows
                    .iter()
                    .position(|row| row.id == row_id)
                    .ok_or(MISSING)?;
                app.rows.remove(index);
                "remove"
            }
            Edit::Toggle(enabled) => {
                app.definition.enabled = enabled;
                app.definition.revision = Uuid::new_v4().to_string();
                if enabled {
                    "enable"
                } else {
                    "disable"
                }
            }
            Edit::Revert => {
                let def = &mut app.definition;
                let previous = def.previous.as_mut().ok_or(MISSING)?;
                std::mem::swap(&mut def.spec, previous);
                def.revision = Uuid::new_v4().to_string();
                "rollback"
            }
        };
        if event == "rollback" {
            return store.release(&mut app, event, "");
        }
        if matches!(event, "remove" | "add") {
            store.save(&mut app, event)?;
        } else {
            store.commit_version(&mut app, event, "")?;
        }
        Ok(json!(app))
    })
}

#[tauri::command]
pub async fn studio_request(
    window: tauri::WebviewWindow,
    db: tauri::State<'_, Arc<Db>>,
    workspace_path: String,
    request: Value,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err(FORBIDDEN.into());
    }
    let db = Arc::clone(db.inner());
    let notify = if request["action"] == "webCollab" {
        matches!(
            request["op"].as_str(),
            Some("patch" | "undo" | "decide" | "authorDecide")
        )
    } else {
        !matches!(
            request["action"].as_str(),
            Some("list" | "check" | "development" | "history" | "webList" | "webRead" | "webRun")
        )
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        desktop_request(&db, &workspace_path, request)
    })
    .await
    .map_err(|_| STORAGE.to_string())??;
    if notify && tauri::Emitter::emit(&window, "ccgui-studio-changed", ()).is_err() {
        eprintln!("[studio] could not announce desktop changes");
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum AgentRequest {
    Catalog {},
    List {
        id: String,
        revision: String,
    },
    Add {
        id: String,
        revision: String,
        values: Value,
    },
}

pub(crate) fn agent_request(
    db: &Db,
    workspace: &str,
    expected_id: &str,
    request: Value,
) -> Result<Value, String> {
    use AgentRequest::*;
    if !request.is_object() {
        return Err(REQUEST.into());
    }
    let request: AgentRequest = serde_json::from_value(request).map_err(|_| REQUEST)?;
    in_workspace(db, workspace, matches!(request, Add { .. }), |store| {
        // The launch binding must still own the registration in this transaction.
        if store.workspace != expected_id {
            return Err(WORKSPACE.into());
        }
        let (id, revision, tool) = match &request {
            Catalog {} => {
                let apps = store
                    .apps(None, true)?
                    .into_iter()
                    .map(|a| a.definition)
                    .filter(|d| d.enabled && !d.spec.tools.is_empty())
                    .map(|d| json!({"spec": d.spec, "revision": d.revision}))
                    .collect();
                return Ok(Value::Array(apps));
            }
            List { id, revision } => (id, revision, "list"),
            Add { id, revision, .. } => (id, revision, "add"),
        };
        let mut app = store.current(id, revision)?;
        if !app.definition.enabled {
            return Err(DISABLED.into());
        }
        if !app.definition.spec.tools.iter().any(|t| t == tool) {
            return Err(FORBIDDEN.into());
        }
        if let Add { values, .. } = request {
            app.add(values)?;
            store.save(&mut app, "agent:add")?;
            return Ok(json!(app.rows.last().ok_or(STORAGE)?));
        }
        Ok(json!(app.rows))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::test_support::Scratch;

    #[path = "author_tests.rs"]
    mod authoring;
    #[path = "collab_tests.rs"]
    mod collaboration;
    #[path = "development_tests.rs"]
    mod lifecycle;
    #[path = "web_tests.rs"]
    mod web;

    fn spec() -> Value {
        json!({
            "id":"tasks","name":"Tasks","description":"","view":"board",
            "fields":[{"key":"title","label":"Title"},{"key":"state","label":"State","options":["New","Done"]}],
            "tools":["list","add"]
        })
    }

    fn fixture() -> (Scratch, Db, String) {
        let scratch = Scratch::new();
        let path = scratch.0.to_str().unwrap().to_owned();
        let db = Db::open_at(&scratch.path("app.db")).unwrap();
        db.0.lock()
            .execute(
                "INSERT INTO workspaces(id,path,name) VALUES('w',?1,'test')",
                [&path],
            )
            .unwrap();
        (scratch, db, path)
    }

    fn apply(spec: &Value, revision: &Value) -> Value {
        json!({"action":"apply","spec":spec,"revision":revision})
    }

    fn action(name: &str, app: &Value) -> Value {
        json!({"action":name,"id":"tasks","revision":app["revision"]})
    }

    fn add(app: &Value, title: &str) -> Value {
        let mut request = action("add", app);
        request["values"] = json!({"title":title,"state":" New "});
        request
    }

    #[test]
    fn strict_spec_and_request_shapes() {
        let (_scratch, db, path) = fixture();
        let ui = |req| desktop_request(&db, &path, req);
        let mut input = spec();
        input["name"] = json!(" 任务 ");
        input["fields"][1]["options"][1] = json!(" Done ");
        let checked = ui(json!({"action":"check","spec":input})).unwrap();
        assert_eq!(checked["name"], "任务");
        assert_eq!(checked["fields"], spec()["fields"]);
        for (key, value) in [
            ("id", json!("a")),
            ("id", json!("UP")),
            ("id", json!("a_b")),
            ("name", json!("  ")),
            ("name", json!("🧪".repeat(61))),
            ("description", json!("x".repeat(301))),
            ("view", json!("script")),
            ("fields", json!([])),
            ("fields", json!([{"key":"x","label":"X"}])),
            ("tools", json!(["list", "list"])),
            ("tools", json!(["remove"])),
            ("script", json!("x")),
        ] {
            let mut invalid = spec();
            invalid[key] = value;
            assert_eq!(
                ui(apply(&invalid, &Value::Null)).unwrap_err(),
                SPEC,
                "{key}"
            );
        }
        for (key, value) in [
            ("key", json!("state")),
            ("key", json!("prototype")),
            ("key", json!("constructor")),
            ("key", json!("x-y")),
            ("label", json!("")),
            ("type", json!("text")),
            ("options", json!(null)),
            ("options", json!(["a", " a "])),
            ("options", json!(["a"])),
        ] {
            let mut invalid = spec();
            invalid["fields"][0][key] = value;
            assert_eq!(
                ui(apply(&invalid, &Value::Null)).unwrap_err(),
                SPEC,
                "{key}"
            );
        }
        let mut invalid = spec();
        invalid.as_object_mut().unwrap().remove("tools");
        assert_eq!(ui(apply(&invalid, &Value::Null)).unwrap_err(), SPEC);
        for request in [
            json!({"action":"apply","spec":spec()}),
            json!({"action":"list","id":"tasks"}),
            json!(["list"]),
            json!({"action":"catalog"}),
        ] {
            assert_eq!(ui(request).unwrap_err(), REQUEST);
        }
        assert_eq!(ui(json!({"action":"list"})).unwrap(), json!([]));
    }

    #[test]
    fn data_survives_reorder_and_rollback_without_reviving_old_revisions() {
        let (_scratch, db, path) = fixture();
        let ui = |req| desktop_request(&db, &path, req);
        let app = ui(apply(&spec(), &Value::Null)).unwrap();
        let token = &app["revision"];
        assert_eq!(ui(apply(&spec(), &Value::Null)).unwrap_err(), CONFLICT);
        assert_eq!(ui(action("rollback", &app)).unwrap_err(), MISSING);
        for values in [
            json!({"title":"example"}),
            json!({"title":"x","state":"Other"}),
            json!({"title":" ","state":"New"}),
            json!({"title":"x","state":"New","extra":1}),
            json!({"title":"x".repeat(1001),"state":"New"}),
        ] {
            let mut req = action("add", &app);
            req["values"] = values;
            assert_eq!(ui(req).unwrap_err(), VALUES);
        }
        let added = ui(add(&app, " 🧪 ")).unwrap();
        assert_eq!(&added["revision"], token);
        assert_eq!(
            added["rows"][0]["values"],
            json!({"title":"🧪","state":"New"})
        );
        let mut update = spec();
        update["fields"][1]["options"][1] = json!("Changed");
        assert_eq!(ui(apply(&update, token)).unwrap_err(), INCOMPATIBLE);
        update = spec();
        update["fields"][0]["key"] = json!("note");
        assert_eq!(ui(apply(&update, token)).unwrap_err(), INCOMPATIBLE);
        update = spec();
        update["fields"].as_array_mut().unwrap().reverse();
        update["fields"][0]["label"] = json!("Status");
        update["view"] = json!("cards");
        update["tools"] = json!([]);
        let changed = ui(apply(&update, token)).unwrap();
        assert_eq!(changed["previous"], spec());
        assert_eq!(
            agent_request(&db, &path, "w", json!({"action":"catalog"})).unwrap(),
            json!([])
        );
        assert_eq!(ui(action("disable", &app)).unwrap_err(), CONFLICT);
        let rolled = ui(action("rollback", &changed)).unwrap();
        assert_eq!(rolled["spec"], spec());
        assert_eq!(rolled["rows"], added["rows"]);
        assert_ne!(rolled["revision"], changed["revision"]);
        assert_ne!(&rolled["revision"], token);
        assert_eq!(ui(add(&app, "stale")).unwrap_err(), CONFLICT);
        let mut remove = action("remove", &rolled);
        remove["rowId"] = rolled["rows"][0]["id"].clone();
        let removed = ui(remove.clone()).unwrap();
        assert_eq!(removed["rows"], json!([]));
        assert_eq!(removed["revision"], rolled["revision"]);
        assert_eq!(ui(remove).unwrap_err(), MISSING);
    }

    #[test]
    fn restart_preserves_rows_and_only_desktop_can_uninstall_current_revision() {
        let (scratch, db, path) = fixture();
        let app = desktop_request(&db, &path, apply(&spec(), &Value::Null)).unwrap();
        agent_request(&db, &path, "w", add(&app, "one")).unwrap();
        drop(db);
        let db = Db::open_at(&scratch.path("app.db")).unwrap();
        let ui = |req| desktop_request(&db, &path, req);
        assert_eq!(
            ui(json!({"action":"list"})).unwrap()[0]["rows"][0]["values"]["title"],
            "one"
        );
        let mut next = spec();
        next["name"] = json!("New");
        let update = ui(apply(&next, &app["revision"])).unwrap();
        let again = ui(apply(&next, &update["revision"])).unwrap();
        assert_eq!(again["previous"], spec());
        assert_eq!(ui(action("uninstall", &app)).unwrap_err(), CONFLICT);
        let remove = action("uninstall", &again);
        assert_eq!(
            agent_request(&db, &path, "w", remove.clone()).unwrap_err(),
            REQUEST
        );
        assert_eq!(ui(remove).unwrap(), Value::Null);
        assert_eq!(ui(json!({"action":"list"})).unwrap(), json!([]));
    }

    #[test]
    fn agent_rechecks_capability_and_exact_workspace_on_every_call() {
        let (scratch, db, path) = fixture();
        let ui = |req| desktop_request(&db, &path, req);
        let pi = |req| agent_request(&db, &path, "w", req);
        assert_eq!(
            agent_request(&db, &path, "stale", json!({"action":"catalog"})).unwrap_err(),
            WORKSPACE
        );
        let catalog = || pi(json!({"action":"catalog"}));
        let mut restricted = spec();
        restricted["tools"] = json!(["add"]);
        let app = ui(apply(&restricted, &Value::Null)).unwrap();
        assert_eq!(
            catalog().unwrap(),
            json!([{"spec":restricted,"revision":app["revision"]}])
        );
        for req in [
            action("disable", &app),
            apply(&spec(), &app["revision"]),
            json!({"action":"catalog","workspace":"other"}),
            json!({"action":"list"}),
        ] {
            assert_eq!(pi(req).unwrap_err(), REQUEST);
        }
        let row = pi(add(&app, "one")).unwrap();
        assert_eq!(row.as_object().unwrap().len(), 2);
        assert_eq!(row["values"]["title"], "one");
        assert_eq!(pi(action("list", &app)).unwrap_err(), FORBIDDEN);
        restricted["tools"] = json!(["list"]);
        let changed = ui(apply(&restricted, &app["revision"])).unwrap();
        assert_eq!(pi(add(&app, "stale")).unwrap_err(), CONFLICT);
        assert_eq!(pi(add(&changed, "ungranted")).unwrap_err(), FORBIDDEN);
        assert_eq!(pi(action("list", &changed)).unwrap(), json!([row]));
        let disabled = ui(action("disable", &changed)).unwrap();
        assert_eq!(catalog().unwrap(), json!([]));
        assert_eq!(pi(action("list", &disabled)).unwrap_err(), DISABLED);
        assert_eq!(ui(add(&disabled, "off")).unwrap_err(), DISABLED);
        let enabled = ui(action("enable", &disabled)).unwrap();
        assert_ne!(enabled["revision"], disabled["revision"]);
        assert_eq!(pi(action("list", &changed)).unwrap_err(), CONFLICT);
        let other = scratch.path("other");
        std::fs::create_dir(&other).unwrap();
        let other = other.to_str().unwrap();
        assert_eq!(
            agent_request(&db, other, "other", action("list", &enabled)).unwrap_err(),
            WORKSPACE
        );
        db.0.lock()
            .execute(
                "INSERT INTO workspaces(id,path,name) VALUES('other',?1,'other')",
                [other],
            )
            .unwrap();
        assert_eq!(
            agent_request(&db, other, "other", action("list", &enabled)).unwrap_err(),
            MISSING
        );
        db.0.lock()
            .execute(
                "UPDATE workspaces SET meta=?1 WHERE id='w'",
                [json!({"wsl":{}}).to_string()],
            )
            .unwrap();
        assert_eq!(catalog().unwrap_err(), WORKSPACE);
        assert_eq!(ui(json!({"action":"list"})).unwrap_err(), WORKSPACE);
        db.0.lock()
            .execute("DELETE FROM workspaces WHERE id='w'", [])
            .unwrap();
        assert_eq!(catalog().unwrap_err(), WORKSPACE);
        db.0.lock()
            .execute(
                "INSERT INTO workspaces(id,path,name) VALUES('w',?1,'test')",
                [&path],
            )
            .unwrap();
        assert_eq!(catalog().unwrap(), json!([]));
        assert!(!local(r"\\wsl$\Ubuntu\repo"));
    }

    #[test]
    fn independent_connections_serialize_writes_and_compare_revisions() {
        let (scratch, db, path) = fixture();
        let other = Db::open_at(&scratch.path("app.db")).unwrap();
        let app = desktop_request(&db, &path, apply(&spec(), &Value::Null)).unwrap();
        std::thread::scope(|s| {
            let a = s.spawn(|| agent_request(&other, &path, "w", add(&app, "A")));
            desktop_request(&db, &path, add(&app, "B")).unwrap();
            a.join().unwrap().unwrap();
        });
        let race = |db: &Db| desktop_request(db, &path, apply(&spec(), &app["revision"]));
        let (left, right) = std::thread::scope(|s| {
            let left = s.spawn(|| race(&other));
            let right = race(&db);
            (left.join().unwrap(), right)
        });
        let (winner, error) = match (left, right) {
            (Ok(winner), Err(error)) | (Err(error), Ok(winner)) => (winner, error),
            _ => panic!("expected exactly one winner"),
        };
        assert_eq!(error, CONFLICT);
        assert_eq!(winner["rows"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn quotas_reject_new_writes_without_losing_existing_data() {
        let (_scratch, db, path) = fixture();
        let ui = |req| desktop_request(&db, &path, req);
        let app = ui(apply(&spec(), &Value::Null)).unwrap();
        for n in 1..=MAX_APPS {
            let mut next = spec();
            next["id"] = json!(format!("app-{n}"));
            let result = ui(apply(&next, &Value::Null));
            if n == MAX_APPS {
                assert_eq!(result.unwrap_err(), LIMIT);
            } else {
                result.unwrap();
            }
        }
        let mut accepted = Vec::new();
        let large = "🧪".repeat(1000);
        for _ in 0..MAX_ROWS {
            match agent_request(&db, &path, "w", add(&app, &large)) {
                Ok(row) => accepted.push(row),
                Err(err) => {
                    assert_eq!(err, LIMIT);
                    break;
                }
            }
        }
        // The byte budget must trigger before the count limit here. Even
        // then, revocation is possible and every confirmed row survives.
        assert!((MAX_LOGS..MAX_ROWS).contains(&accepted.len()));
        let disabled = ui(action("disable", &app)).unwrap();
        assert_eq!(disabled["logs"].as_array().unwrap().len(), MAX_LOGS);
        assert_eq!(disabled["rows"], Value::Array(accepted));
    }
}
