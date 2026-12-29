//! Workspace-scoped Studio control plane. All policy decisions, CAS checks,
//! proposal consumption and app writes share one SQLite transaction.
use super::*;

const MAX_VERSIONS: usize = 32;
const VERIFICATION: &str = "studio_verification_failed";

// Context is optional: no DDL, no writer lock and no materialization of drafts
// or business rows. Re-check consent and registration in the same read snapshot.
pub(crate) fn studio_inventory(
    db: &Db,
    workspace: &str,
    expected_id: &str,
) -> Result<Value, String> {
    in_workspace(db, workspace, false, |store| {
        if store.workspace != expected_id {
            return Err(WORKSPACE.into());
        }
        let exists: bool = store.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='studio_development')",
            [], |row| row.get(0),
        ).map_err(storage)?;
        if !exists {
            return Ok(Value::Null);
        }
        let enabled: bool = store
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM studio_development
                 WHERE workspace_id=?1 AND state -> 'enabled' = 'true')",
                [store.workspace],
                |row| row.get(0),
            )
            .map_err(storage)?;
        if !enabled {
            return Ok(Value::Null);
        }
        let mut apps = Vec::new();
        for app in store.apps(None, true)? {
            let def = app.definition;
            let spec = Spec::parse(json!(def.spec))?;
            apps.push(json!({
                "id":spec.id, "name":spec.name, "view":spec.view, "enabled":def.enabled
            }));
        }
        Ok(json!(apps))
    })
}

#[derive(Default, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Mode {
    #[default]
    Manual,
    Smart,
    Auto,
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    enabled: bool,
    #[serde(default, rename = "forceVerification")]
    force_verification: bool,
    mode: Mode,
    drafts: Vec<Draft>,
    pending: Vec<Proposal>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    draft_id: String,
    id: String,
    revision: Option<String>,
    spec: Spec,
    summary: String,
    preview: Vec<Row>,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Publish,
    Rollback,
    Disable,
    Enable,
    Uninstall,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Proposal {
    proposal_id: String,
    action: Action,
    #[serde(flatten)]
    draft: Draft,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Version {
    version_id: String,
    spec: Spec,
    summary: String,
    created_at: u64,
}

fn token() -> String {
    Uuid::new_v4().to_string()
}

fn version(spec: &Spec, summary: &str) -> Version {
    Version {
        version_id: token(),
        spec: spec.clone(),
        summary: summary.to_owned(),
        created_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
    }
}

impl Store<'_> {
    fn ensure_development(&self) -> Result<(), String> {
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS studio_development(
                workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
                state TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS studio_versions(
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                app_id TEXT NOT NULL, history TEXT NOT NULL,
                PRIMARY KEY(workspace_id,app_id)
             );",
            )
            .map_err(storage)
    }

    fn development(&self) -> Result<State, String> {
        let state: Option<String> = self
            .conn
            .query_row(
                "SELECT state FROM studio_development WHERE workspace_id=?1",
                [self.workspace],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage)?;
        match state {
            Some(s) => serde_json::from_str(&s).map_err(|_| STORAGE.into()),
            None => Ok(State::default()),
        }
    }

    fn persist(&self, state: &State) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO studio_development(workspace_id,state) VALUES(?1,?2)
             ON CONFLICT(workspace_id) DO UPDATE SET state=excluded.state",
                params![
                    self.workspace,
                    serde_json::to_string(state).map_err(|_| STORAGE)?
                ],
            )
            .map_err(storage)?;
        Ok(())
    }

    fn metadata(&self, id: &str) -> Result<Option<Definition>, String> {
        Ok(self.apps(Some(id), true)?.pop().map(|a| a.definition))
    }

    fn history(&self, id: &str) -> Result<Vec<Version>, String> {
        let current = self.metadata(id)?.ok_or(MISSING)?;
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT history FROM studio_versions WHERE workspace_id=?1 AND app_id=?2",
                params![self.workspace, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage)?;
        if let Some(raw) = raw {
            return serde_json::from_str(&raw).map_err(|_| STORAGE.into());
        }
        // Stable synthetic IDs for apps created before Studio history existed.
        let mut history = Vec::new();
        for (spec, tag) in [
            (Some(current.spec), "current"),
            (current.previous, "previous"),
        ] {
            if let Some(spec) = spec {
                history.push(Version {
                    spec,
                    version_id: format!("{}:{tag}", current.revision),
                    summary: String::new(),
                    created_at: 0,
                });
            }
        }
        Ok(history)
    }

    fn target_version(&self, id: &str, version_id: &str) -> Result<Spec, String> {
        self.history(id)?
            .into_iter()
            .find(|v| v.version_id == version_id)
            .map(|v| v.spec)
            .ok_or_else(|| MISSING.into())
    }

    // Return the policy from the same snapshot that consumed the proposal.
    pub(super) fn commit_version(
        &self,
        app: &mut App,
        event: &str,
        summary: &str,
    ) -> Result<bool, String> {
        self.ensure_development()?;
        let spec = &app.definition.spec;
        let mut history = match self.history(&spec.id) {
            Ok(list) => list,
            Err(e) if e == MISSING => vec![],
            Err(e) => return Err(e),
        };
        if history.first().is_none_or(|v| v.spec != *spec) {
            history.insert(0, version(spec, summary));
            history.truncate(MAX_VERSIONS);
        }
        self.conn
            .execute(
                "INSERT INTO studio_versions(workspace_id,app_id,history) VALUES(?1,?2,?3)
             ON CONFLICT(workspace_id,app_id) DO UPDATE SET history=excluded.history",
                params![
                    self.workspace,
                    spec.id,
                    serde_json::to_string(&history).map_err(|_| STORAGE)?
                ],
            )
            .map_err(storage)?;
        let mut state = self.development()?;
        state.pending.retain(|p| p.draft.id != spec.id);
        if event == "apply" {
            state.drafts.retain(|d| d.spec != *spec);
        }
        self.persist(&state)?;
        self.save(app, event)?;
        Ok(state.force_verification)
    }

    // Only opt-in verification runs inside the write transaction. The default
    // receipt describes a committed change, not a successful acceptance test.
    pub(super) fn release(
        &self,
        app: &mut App,
        event: &str,
        summary: &str,
    ) -> Result<Value, String> {
        if !self.commit_version(app, event, summary)? {
            let mut result = json!(app);
            result["verified"] = json!(false);
            return Ok(result);
        }
        let expected = &app.definition;
        let id = &expected.spec.id;
        let actual = self
            .current(id, &expected.revision)
            .map_err(|_| VERIFICATION)?;
        let installed = &actual.definition;
        if installed.spec != expected.spec
            || installed.enabled != expected.enabled
            || actual.rows != app.rows
            || Spec::parse(json!(installed.spec)).map_err(|_| VERIFICATION)? != installed.spec
        {
            return Err(VERIFICATION.into());
        }
        // history() can synthesize a legacy entry: require a real stored head.
        let head: Option<String> = self
            .conn
            .query_row(
                "SELECT history -> 0 FROM studio_versions WHERE workspace_id=?1 AND app_id=?2",
                params![self.workspace, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| VERIFICATION)?
            .flatten();
        let version: Version =
            serde_json::from_str(head.as_deref().ok_or(VERIFICATION)?).map_err(|_| VERIFICATION)?;
        if version.spec != installed.spec || version.version_id.is_empty() {
            return Err(VERIFICATION.into());
        }
        sample(&installed.spec).map_err(|_| VERIFICATION)?;
        let mut result = json!(actual);
        result["verified"] = json!(true);
        result["checks"] = json!([
            "schema",
            "installed_spec",
            "installed_revision",
            "enabled_state",
            "version_history",
            "sample_add",
            "sample_list"
        ]);
        Ok(result)
    }

    pub(super) fn uninstall(&self, id: &str, revision: &str) -> Result<Value, String> {
        self.current(id, revision)?;
        self.ensure_development()?;
        let mut state = self.development()?;
        state.pending.retain(|p| p.draft.id != id);
        self.persist(&state)?;
        let key = params![self.workspace, id];
        self.conn
            .execute(
                "DELETE FROM studio_versions WHERE workspace_id=?1 AND app_id=?2",
                key,
            )
            .map_err(storage)?;
        self.conn
            .execute(
                "DELETE FROM plugin_studio_apps WHERE workspace_id=?1 AND app_id=?2",
                key,
            )
            .map_err(storage)?;
        Ok(Value::Null)
    }

    fn restore(&self, id: &str, revision: &str, spec: Spec) -> Result<Value, String> {
        let mut app = self.current(id, revision)?;
        let def = &mut app.definition;
        if spec.id != id || !def.spec.compatible(&spec) {
            return Err(INCOMPATIBLE.into());
        }
        if spec != def.spec {
            def.previous = Some(std::mem::replace(&mut def.spec, spec));
        }
        def.revision = token();
        self.release(&mut app, "rollback", "")
    }
}

// Exercise the same required-field, enum and serialization paths as real
// insertions, in a throwaway app that never touches the production row set.
fn sample(spec: &Spec) -> Result<Vec<Row>, String> {
    let mut app = App {
        definition: Definition {
            spec: spec.clone(),
            revision: token(),
            enabled: true,
            previous: None,
            logs: vec![],
        },
        rows: vec![],
    };
    for index in 0..3 {
        let mut values = json!({});
        for field in &spec.fields {
            let value = match &field.options {
                Some(options) => options[index % options.len()].clone(),
                None => format!("{} · {}", field.label, index + 1),
            };
            values[&field.key] = json!(value);
        }
        app.add(values.clone())?;
        if json!(app.rows[index].values) != values {
            return Err(VALUES.into());
        }
    }
    let data = serde_json::to_vec(&app.rows).map_err(|_| STORAGE)?;
    let restored: Vec<Row> = serde_json::from_slice(&data).map_err(|_| STORAGE)?;
    if restored != app.rows {
        return Err(STORAGE.into());
    }
    Ok(restored)
}

impl Draft {
    fn new(spec: Spec, revision: Option<String>, summary: String) -> Result<Self, String> {
        if summary.chars().count() > 300
            || serde_json::to_vec(&spec).map_err(|_| SPEC)?.len() > 32768
        {
            return Err(SPEC.into());
        }
        Ok(Self {
            draft_id: token(),
            id: spec.id.clone(),
            revision,
            preview: sample(&spec)?,
            spec,
            summary,
        })
    }

    fn check(&self, store: &Store<'_>) -> Result<Option<Definition>, String> {
        let current = store.metadata(&self.id)?;
        if current.as_ref().map(|d| &d.revision) != self.revision.as_ref() {
            return Err(CONFLICT.into());
        }
        if current
            .as_ref()
            .is_some_and(|d| !d.spec.compatible(&self.spec))
        {
            return Err(INCOMPATIBLE.into());
        }
        if current.is_none() && store.apps(None, true)?.len() >= MAX_APPS {
            return Err(LIMIT.into());
        }
        Ok(current)
    }

    fn receipt(&self, action: &str, status: &str) -> Value {
        let mut receipt = json!(self);
        receipt["action"] = json!(action);
        receipt["status"] = json!(status);
        receipt["checks"] = json!(["schema", "compatibility", "sample_add", "sample_list"]);
        receipt
    }
}

impl Proposal {
    fn automatic(&self, mode: Mode, current: Option<&Definition>) -> bool {
        if mode == Mode::Manual {
            return false;
        }
        let spec = &self.draft.spec;
        let safe_update = current.is_some_and(|d| {
            d.enabled && spec.tools.iter().all(|tool| d.spec.tools.contains(tool))
        });
        match self.action {
            Action::Publish => {
                safe_update || (mode == Mode::Auto && current.is_none() && spec.tools.is_empty())
            }
            Action::Disable => true,
            Action::Enable => mode == Mode::Auto && spec.tools.is_empty(),
            Action::Rollback => mode == Mode::Auto && safe_update,
            Action::Uninstall => false,
        }
    }

    fn receipt(&self, status: &str) -> Value {
        json!({"status":status,"action":self.action,"id":self.draft.id,
            "revision":self.draft.revision,"proposalId":self.proposal_id,
            "summary":self.draft.summary,"spec":self.draft.spec,"preview":self.draft.preview})
    }

    fn execute(self, store: &Store<'_>) -> Result<Value, String> {
        let draft = &self.draft;
        draft.check(store)?;
        let id = &draft.id;
        let revision = draft.revision.as_deref().unwrap_or_default();
        let mut result = self.receipt("applied");
        let enabled = match self.action {
            Action::Publish | Action::Rollback => {
                let installed = if self.action == Action::Publish {
                    store.apply(draft.spec.clone(), json!(draft.revision), &draft.summary)?
                } else {
                    store.restore(id, revision, draft.spec.clone())?
                };
                // Never expose the desktop response itself: it contains business rows.
                for key in ["revision", "enabled", "verified", "checks"] {
                    if let Some(value) = installed.get(key) {
                        result[key] = value.clone();
                    }
                }
                if installed["verified"] == false {
                    result["next"] = json!({
                        "action":"verify", "id":id, "revision":installed["revision"]
                    });
                }
                return Ok(result);
            }
            Action::Disable | Action::Enable => {
                let mut app = store.current(id, revision)?;
                let enabled = self.action == Action::Enable;
                app.definition.enabled = enabled;
                app.definition.revision = token();
                store.commit_version(&mut app, if enabled { "enable" } else { "disable" }, "")?;
                enabled
            }
            Action::Uninstall => {
                store.uninstall(id, revision)?;
                if store.metadata(id)?.is_some() {
                    return Err(STORAGE.into());
                }
                result["revision"] = Value::Null;
                return Ok(result);
            }
        };
        let actual = store.metadata(id)?.ok_or(STORAGE)?;
        if actual.spec != draft.spec || actual.enabled != enabled {
            return Err(STORAGE.into());
        }
        result["revision"] = json!(actual.revision);
        result["enabled"] = json!(enabled);
        result["checks"] = json!(["installed_spec", "enabled_state"]);
        Ok(result)
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Desktop {
    Development {},
    Policy {
        enabled: bool,
        mode: Mode,
        force_verification: Option<bool>,
    },
    Approve {
        proposal_id: String,
    },
    Reject {
        proposal_id: String,
    },
    Discard {
        draft_id: String,
    },
    History {
        id: String,
    },
    Restore {
        id: String,
        revision: String,
        version_id: String,
    },
}

pub(super) fn is_desktop_action(request: &Value) -> bool {
    matches!(
        request["action"].as_str(),
        Some("development" | "policy" | "approve" | "reject" | "discard" | "history" | "restore")
    )
}

pub(super) fn desktop(db: &Db, path: &str, request: Value) -> Result<Value, String> {
    let op: Desktop = serde_json::from_value(request).map_err(|_| REQUEST)?;
    in_workspace(db, path, true, |store| {
        store.ensure_development()?;
        let mut state = store.development()?;
        match op {
            Desktop::Development {} => return Ok(json!(state)),
            Desktop::History { id } => return Ok(json!(store.history(&id)?)),
            Desktop::Restore {
                id,
                revision,
                version_id,
            } => return store.restore(&id, &revision, store.target_version(&id, &version_id)?),
            Desktop::Policy {
                enabled,
                mode,
                force_verification,
            } => {
                // An older desktop client may not know about this preference.
                let force = force_verification.unwrap_or(state.force_verification);
                if state.enabled != enabled
                    || state.mode != mode
                    || state.force_verification != force
                {
                    state.pending.clear();
                }
                state.enabled = enabled;
                state.mode = mode;
                state.force_verification = force;
            }
            Desktop::Discard { draft_id } => {
                let index = state
                    .drafts
                    .iter()
                    .position(|d| d.draft_id == draft_id)
                    .ok_or(MISSING)?;
                state.drafts.remove(index);
                state.pending.retain(|p| p.draft.draft_id != draft_id);
            }
            Desktop::Approve { ref proposal_id } | Desktop::Reject { ref proposal_id } => {
                let index = state
                    .pending
                    .iter()
                    .position(|p| &p.proposal_id == proposal_id)
                    .ok_or(MISSING)?;
                let proposal = state.pending.remove(index);
                if matches!(op, Desktop::Approve { .. }) {
                    if !state.enabled {
                        return Err(FORBIDDEN.into());
                    }
                    return proposal.execute(store);
                }
                store.persist(&state)?;
                return Ok(proposal.receipt("rejected"));
            }
        }
        store.persist(&state)?;
        Ok(json!(state))
    })
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Developer {
    Catalog {},
    Inspect {
        id: String,
    },
    History {
        id: String,
    },
    Logs {
        id: String,
    },
    Verify {
        id: String,
        revision: Option<String>,
    },
    Open {
        id: String,
    },
    Create {
        spec: Value,
        #[serde(default)]
        summary: String,
        draft_id: Option<String>,
    },
    Update {
        spec: Value,
        revision: String,
        #[serde(default)]
        summary: String,
        draft_id: Option<String>,
    },
    Validate {
        draft_id: String,
    },
    Preview {
        draft_id: String,
    },
    Test {
        draft_id: String,
    },
    Diff {
        draft_id: String,
    },
    Publish {
        draft_id: String,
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
        version_id: Option<String>,
    },
}

pub(crate) fn developer_request(
    db: &Db,
    workspace: &str,
    expected_id: &str,
    request: Value,
) -> Result<Value, String> {
    if !request.is_object() {
        return Err(REQUEST.into());
    }
    let action = request["action"].as_str().ok_or(REQUEST)?.to_owned();
    let op: Developer = serde_json::from_value(request).map_err(|_| REQUEST)?;
    let revision = match &op {
        Developer::Update { revision, .. } => Some(revision.clone()),
        _ => None,
    };
    let version_id = match &op {
        Developer::Rollback { version_id, .. } => version_id.clone(),
        _ => None,
    };
    in_workspace(db, workspace, true, |store| {
        if store.workspace != expected_id {
            return Err(WORKSPACE.into());
        }
        store.ensure_development()?;
        let mut state = store.development()?;
        if !state.enabled {
            return Err(FORBIDDEN.into());
        }
        use Developer::*;
        let (intent, draft) = match op {
            Catalog {} => {
                let apps=store.apps(None,true)?.into_iter().map(|a|{
                    let d=a.definition;
                    json!({"id":d.spec.id,"name":d.spec.name,"revision":d.revision,"enabled":d.enabled})
                }).collect::<Vec<_>>();
                let drafts = state
                    .drafts
                    .iter()
                    .map(|d| json!({"draftId":d.draft_id,"id":d.id,"revision":d.revision}))
                    .collect::<Vec<_>>();
                return Ok(json!({
                    "mode":state.mode, "forceVerification":state.force_verification,
                    "apps":apps, "drafts":drafts
                }));
            }
            History { id } => return Ok(json!(store.history(&id)?)),
            Verify { id, revision } => {
                let def = store.metadata(&id)?.ok_or(MISSING)?;
                if revision.as_ref().is_some_and(|r| r != &def.revision) {
                    return Err(CONFLICT.into());
                }
                let spec = Spec::parse(json!(def.spec))?;
                let preview = sample(&spec)?;
                let mut checks = vec![
                    "installed_spec",
                    "sample_add",
                    "sample_list",
                    "enabled_state",
                ];
                if revision.is_some() {
                    checks.push("installed_revision");
                }
                // Return evidence for Pi to compare against the request, never real rows.
                return Ok(json!({
                    "status":"verified", "action":action, "id":id, "revision":def.revision,
                    "enabled":def.enabled, "spec":spec, "preview":preview, "checks":checks
                }));
            }
            Inspect { id } | Logs { id } | Open { id } => {
                let def = store.metadata(&id)?.ok_or(MISSING)?;
                return match action.as_str() {
                    "inspect" => {
                        Ok(json!({"spec":def.spec,"revision":def.revision,"enabled":def.enabled}))
                    }
                    "logs" => Ok(json!(def.logs)),
                    _ => {
                        Ok(json!({"status":"open","action":action,"revision":def.revision,"id":id}))
                    }
                };
            }
            Create {
                spec,
                summary,
                draft_id,
            }
            | Update {
                spec,
                summary,
                draft_id,
                ..
            } => {
                let draft = Draft::new(Spec::parse(spec)?, revision, summary)?;
                draft.check(store)?;
                let index = state.drafts.iter().position(|d| d.id == draft.id);
                if index.map(|i| &state.drafts[i].draft_id) != draft_id.as_ref() {
                    return Err(CONFLICT.into());
                }
                if let Some(i) = index {
                    state
                        .pending
                        .retain(|p| p.draft.draft_id != state.drafts[i].draft_id);
                    state.drafts.remove(i);
                }
                if state.drafts.len() >= MAX_APPS {
                    return Err(LIMIT.into());
                }
                let result = draft.receipt(&action, "draft");
                state.drafts.insert(0, draft);
                store.persist(&state)?;
                return Ok(result);
            }
            Validate { draft_id }
            | Preview { draft_id }
            | Diff { draft_id }
            | Test { draft_id }
            | Publish { draft_id } => {
                let mut draft = state
                    .drafts
                    .iter()
                    .find(|d| d.draft_id == draft_id)
                    .ok_or(MISSING)?
                    .clone();
                let current = draft.check(store)?;
                if action != "publish" {
                    draft.preview = sample(&draft.spec)?;
                    let mut result = draft.receipt(&action, "preview");
                    if action == "diff" {
                        result["current"] = json!(current.map(|d| d.spec));
                    }
                    return Ok(result);
                }
                (Action::Publish, draft)
            }
            Enable { id, revision }
            | Disable { id, revision }
            | Uninstall { id, revision }
            | Rollback { id, revision, .. } => {
                let current = store.metadata(&id)?.ok_or(MISSING)?;
                if revision != current.revision {
                    return Err(CONFLICT.into());
                }
                let (intent, spec) = match action.as_str() {
                    "enable" => (Action::Enable, current.spec),
                    "disable" => (Action::Disable, current.spec),
                    "uninstall" => (Action::Uninstall, current.spec),
                    _ => {
                        let spec = match version_id {
                            Some(v) => store.target_version(&id, &v)?,
                            None => current.previous.ok_or(MISSING)?,
                        };
                        (Action::Rollback, spec)
                    }
                };
                (intent, Draft::new(spec, Some(revision), String::new())?)
            }
        };
        let proposal = Proposal {
            proposal_id: token(),
            action: intent,
            draft,
        };
        let current = proposal.draft.check(store)?;
        if proposal.automatic(state.mode, current.as_ref()) {
            return proposal.execute(store);
        }
        if let Some(existing) = state
            .pending
            .iter()
            .find(|p| p.draft.id == proposal.draft.id)
        {
            if existing.action == proposal.action && existing.draft.spec == proposal.draft.spec {
                return Ok(existing.receipt("pending"));
            }
            return Err(CONFLICT.into());
        }
        if state.pending.len() >= MAX_APPS {
            return Err(LIMIT.into());
        }
        let result = proposal.receipt("pending");
        state.pending.insert(0, proposal);
        store.persist(&state)?;
        Ok(result)
    })
}
