//! A lease lives on the single writer connection, not in the workspace DB.
//! Revocation, session/page checks and mutations serialize in the same
//! IMMEDIATE transaction. No rights, drafts or selection survive a restart.
use super::*;
use crate::preview_protocol::issue_collab_preview;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rights {
    read: bool,
    write: bool,
    source: bool,
    suggest: bool,
    diagnostics: bool,
    selected_only: bool,
}

#[derive(Serialize, Deserialize)]
struct Lease {
    grant: String,
    id: String,
    name: String,
    revision: String,
    session: String,
    rights: Rights,
    selection: Vec<String>,
    scope: Vec<String>,
    errors: Vec<String>,
}

fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str, String> {
    v[k].as_str()
        .filter(|s| !s.is_empty())
        .ok_or(REQUEST.into())
}

fn prepare(s: &Store<'_>) -> Result<(), String> {
    s.conn
        .execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS web_leases(
            workspace TEXT, session TEXT, grant_id TEXT UNIQUE, lease TEXT, expires INTEGER,
            proposal TEXT, draft TEXT, PRIMARY KEY(workspace,session));
         CREATE TEMP TABLE IF NOT EXISTS web_decisions(
            workspace TEXT, session TEXT, page TEXT, op TEXT, result TEXT,
            PRIMARY KEY(workspace,session,page,op));
         DELETE FROM web_leases WHERE expires <= unixepoch();",
        )
        .map_err(storage)
}

impl Lease {
    fn save(&self, s: &Store<'_>, start: bool) -> Result<(), String> {
        let encoded = serde_json::to_string(self).map_err(|_| STORAGE)?;
        if start {
            s.conn.execute(
                "INSERT OR REPLACE INTO web_leases(workspace,session,grant_id,lease,expires)
                 VALUES(?1,?2,?3,?4,unixepoch()+90)",
                params![s.workspace, self.session, self.grant, encoded],
            )
        } else {
            s.conn.execute(
                "UPDATE web_leases SET lease=?1 WHERE grant_id=?2",
                params![encoded, self.grant],
            )
        }
        .map_err(storage)?;
        Ok(())
    }

    fn load(s: &Store<'_>, path: &str, session: &str) -> Result<Self, String> {
        let encoded: String = s
            .conn
            .query_row(
                "SELECT lease FROM web_leases WHERE workspace=?1 AND session=?2",
                params![s.workspace, session],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage)?
            .ok_or(FORBIDDEN)?;
        let lease: Self = serde_json::from_str(&encoded).map_err(|_| STORAGE)?;
        check_session(s, path, session)?;
        s.check_page_revision(&lease.id, &lease.revision)?;
        Ok(lease)
    }

    fn actor(&self) -> String {
        format!("pi:{}", self.session)
    }

    fn pending(&self, s: &Store<'_>) -> Result<Value, String> {
        let item: Option<String> = s
            .conn
            .query_row(
                "SELECT proposal FROM web_leases WHERE grant_id=?1",
                [&self.grant],
                |r| r.get(0),
            )
            .map_err(storage)?;
        serde_json::from_str(item.as_deref().unwrap_or("null")).map_err(|_| STORAGE.into())
    }

    fn set_pending(&self, s: &Store<'_>, value: &Value) -> Result<(), String> {
        s.conn
            .execute(
                "UPDATE web_leases SET proposal=?1 WHERE grant_id=?2",
                params![value.to_string(), self.grant],
            )
            .map_err(storage)?;
        Ok(())
    }

    fn decision(&self, s: &Store<'_>, op: &str) -> Result<Option<Value>, String> {
        let result: Option<String> = s.conn.query_row(
            "SELECT result FROM web_decisions WHERE workspace=?1 AND session=?2 AND page=?3 AND op=?4",
            params![s.workspace,self.session,self.id,op], |r| r.get(0),
        ).optional().map_err(storage)?;
        result
            .map(|v| serde_json::from_str(&v).map_err(|_| STORAGE.into()))
            .transpose()
    }

    fn decide(&self, s: &Store<'_>, req: &Value) -> Result<Value, String> {
        let pending = self.pending(s)?;
        let proposal = field(req, "proposalId")?;
        if pending["proposalId"] != proposal {
            return Err(CONFLICT.into());
        }
        let accept = req["accept"].as_bool().ok_or(REQUEST)?;
        let patch = pending["kind"] == "patch";
        let op = field(&pending, "operationId")?;
        let result = if !accept {
            json!({"status":"rejected","operationId":op})
        } else if patch {
            self.check_ops(&pending["request"])?;
            state::request(s, &self.id, &self.actor(), &pending["request"])?
        } else {
            let create = pending["kind"] == "create";
            let html = self.draft_html(s)?;
            let page = s.page_save(
                if create { Value::Null } else { json!(self.id) },
                if create {
                    Value::Null
                } else {
                    json!(self.revision)
                },
                field(&pending, "name")?.to_owned(),
                html,
            )?;
            json!({"status":"applied","operationId":op,"pageId":page["id"],
                "revision":page["revision"],"pageName":page["name"],"sourceChanged":!create})
        };
        if !patch || !accept {
            s.conn
                .execute(
                    "INSERT INTO web_decisions VALUES(?1,?2,?3,?4,?5)",
                    params![s.workspace, self.session, self.id, op, result.to_string()],
                )
                .map_err(storage)?;
            s.conn
                .execute_batch(
                    "DELETE FROM web_decisions WHERE rowid NOT IN
                 (SELECT rowid FROM web_decisions ORDER BY rowid DESC LIMIT 128)",
                )
                .map_err(storage)?;
        }
        s.conn
            .execute(
                "UPDATE web_leases SET proposal=NULL,draft=NULL WHERE grant_id=?1",
                [&self.grant],
            )
            .map_err(storage)?;
        Ok(result)
    }

    fn draft_html(&self, s: &Store<'_>) -> Result<String, String> {
        s.conn
            .query_row(
                "SELECT draft FROM web_leases WHERE grant_id=?1",
                [&self.grant],
                |r| r.get(0),
            )
            .map_err(storage)
    }

    fn check_ops(&self, req: &Value) -> Result<bool, String> {
        if !self.rights.write {
            return Err(FORBIDDEN.into());
        }
        let ops = req["ops"]
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= 100)
            .ok_or(REQUEST)?;
        for change in ops {
            let key = field(change, "key")?;
            if self.rights.selected_only && !self.scope.iter().any(|k| k == key) {
                return Err(FORBIDDEN.into());
            }
            if key.len() > 128
                || !matches!(change["op"].as_str(), Some("set" | "delete"))
                || change["expectedKeyRev"].as_u64().is_none()
                || (change["op"] == "set" && change.get("value").is_none())
            {
                return Err(REQUEST.into());
            }
        }
        Ok(ops.len() > 10 || ops.iter().any(|o| o["op"] == "delete"))
    }

    fn patch(&self, s: &Store<'_>, req: &Value) -> Result<Value, String> {
        let review = self.check_ops(req)?;
        let op = field(req, "operationId")?;
        if op.len() > 128 || req.to_string().len() > 1024 * 1024 + 65536 {
            return Err(LIMIT.into());
        }
        if self.decision(s, op)?.is_some() {
            return Err(CONFLICT.into());
        }
        let pending = self.pending(s)?;
        if pending["operationId"] == op && pending["request"] != *req {
            return Err(CONFLICT.into());
        }
        if !review {
            return state::request(s, &self.id, &self.actor(), req);
        }
        let prior = state::request(
            s,
            &self.id,
            &self.actor(),
            &json!({"action":"receipt","operationId":op}),
        )?;
        if prior["status"] == "applied" {
            // The state service checks that the original payload is identical.
            return state::request(s, &self.id, &self.actor(), req);
        }
        let proposal = if pending.is_null() {
            let id = Uuid::new_v4().to_string();
            self.set_pending(
                s,
                &json!({"kind":"patch","proposalId":id,"operationId":op,"request":req}),
            )?;
            id
        } else if pending["request"] == *req {
            field(&pending, "proposalId")?.to_owned()
        } else {
            return Err(CONFLICT.into());
        };
        Ok(json!({"status":"pending","operationId":op,"proposalId":proposal}))
    }

    fn propose(&self, s: &Store<'_>, req: &Value) -> Result<Value, String> {
        let kind = field(req, "action")?;
        if !self.rights.suggest || (kind != "create" && !self.rights.source) {
            return Err(FORBIDDEN.into());
        }
        if self.pending(s)?["status"] == "pending" || self.pending(s)?["kind"] == "patch" {
            return Err(CONFLICT.into());
        }
        let (name, html) = source::propose(s, &self.id, req)?;
        let before = if kind == "create" {
            String::new()
        } else {
            page_html(s, &self.id)?
        };
        let id = Uuid::new_v4().to_string();
        let preview = source::diff(&before, &html);
        self.set_pending(
            s,
            &json!({"kind":kind,"name":name,"draftId":id,"status":"draft",
            "baseRevision":self.revision,"diff":preview}),
        )?;
        s.conn
            .execute(
                "UPDATE web_leases SET draft=?1 WHERE grant_id=?2",
                params![html, self.grant],
            )
            .map_err(storage)?;
        Ok(json!({"status":"draft","draftId":id,"diff":preview}))
    }

    fn agent(&self, s: &Store<'_>, mut req: Value) -> Result<Value, String> {
        let action = field(&req, "action")?.to_owned();
        let r = &self.rights;
        match action.as_str() {
            "catalog" | "context" => {
                let selection: Vec<_> = self
                    .selection
                    .iter()
                    .filter(|k| !r.selected_only || self.scope.contains(k))
                    .collect();
                Ok(
                    json!({"rights":r,"selection":if r.read {selection} else {vec![]},
                    "scope":self.scope,"revision":self.revision}),
                )
            }
            "state" if r.read => {
                if r.selected_only {
                    if self.scope.is_empty() || req.get("cursor").is_some() {
                        return Err(FORBIDDEN.into());
                    }
                    if req.get("keys").is_none() {
                        req["keys"] = json!(self.scope)
                    }
                    if req["keys"]
                        .as_array()
                        .filter(|a| !a.is_empty())
                        .ok_or(REQUEST)?
                        .iter()
                        .any(|k| !self.scope.iter().any(|id| k == id))
                    {
                        return Err(FORBIDDEN.into());
                    }
                }
                state::request(s, &self.id, &self.actor(), &req)
            }
            "patch" => self.patch(s, &req),
            "receipt" if r.write || r.suggest => {
                let op = field(&req, "operationId")?;
                let pending = self.pending(s)?;
                if pending["operationId"] == op {
                    return Ok(
                        json!({"status":"pending","operationId":op,"proposalId":pending["proposalId"]}),
                    );
                }
                if let Some(result) = self.decision(s, op)? {
                    return Ok(result);
                }
                if !r.write {
                    return Ok(json!({"status":"unknown","operationId":op}));
                }
                let result = state::request(s, &self.id, &self.actor(), &req)?;
                if r.selected_only
                    && result["keys"].as_array().is_some_and(|keys| {
                        keys.iter().any(|k| !self.scope.iter().any(|id| k == id))
                    })
                {
                    return Err(FORBIDDEN.into());
                }
                Ok(result)
            }
            "errors" if r.diagnostics => Ok(json!({"errors":self.errors,"revision":self.revision})),
            "read" | "history" | "diff" if r.source => source::request(s, &self.id, &req),
            "create" | "edit" | "rollback" => self.propose(s, &req),
            "publish" if r.suggest => {
                let mut draft = self.pending(s)?;
                if draft["draftId"] != field(&req, "draftId")? {
                    return Err(CONFLICT.into());
                }
                if draft["status"] == "draft" {
                    draft["status"] = json!("pending");
                    draft["proposalId"] = json!(Uuid::new_v4().to_string());
                    draft["operationId"] = draft["proposalId"].clone();
                    self.set_pending(s, &draft)?;
                }
                Ok(
                    json!({"status":"pending","proposalId":draft["proposalId"],"operationId":draft["operationId"]}),
                )
            }
            _ => Err(FORBIDDEN.into()),
        }
    }
}

fn page_html(s: &Store<'_>, id: &str) -> Result<String, String> {
    s.conn
        .query_row(
            "SELECT html FROM plugin_studio_pages WHERE workspace_id=?1 AND id=?2",
            params![s.workspace, id],
            |r| r.get(0),
        )
        .map_err(storage)
}

fn check_session(s: &Store<'_>, path: &str, session: &str) -> Result<(), String> {
    let exists:bool=s.conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE engine='pi' AND session_id=?1 AND workspace_path=?2)",
        params![session,path],|r|r.get(0)).map_err(storage)?;
    if !exists {
        return Err(FORBIDDEN.into());
    }
    Ok(())
}

pub(crate) fn web_agent_request(
    db: &Db,
    path: &str,
    workspace: &str,
    session: &str,
    run: &str,
    mut req: Value,
) -> Result<Value, String> {
    let action = field(&req, "action")?.to_owned();
    let grant = req.as_object_mut().ok_or(REQUEST)?.remove("grantId");
    in_workspace(db, path, true, |s| {
        if s.workspace != workspace {
            return Err(WORKSPACE.into());
        }
        prepare(s)?;
        if let Some(result) = author::agent(s, session, run, &req, grant.as_ref())? {
            return Ok(result);
        }
        let lease = match Lease::load(s, path, session) {
            Err(e) if action == "catalog" && e == FORBIDDEN => {
                return Ok(json!({"web":1,"action":"catalog","pages":[]}))
            }
            result => result?,
        };
        if !matches!(action.as_str(), "catalog" | "context")
            && grant.as_ref().and_then(Value::as_str) != Some(&lease.grant)
        {
            return Err(FORBIDDEN.into());
        }
        let mut data = lease.agent(s, req)?;
        if !data.is_object() {
            data = json!({(action.clone()):data})
        }
        data["web"] = json!(1);
        data["action"] = json!(action);
        data["id"] = json!(lease.id);
        if data.get("name").is_none() {
            data["name"] = json!(lease.name);
        }
        data["grantId"] = json!(lease.grant);
        data["baseRevision"] = json!(lease.revision);
        Ok(data)
    })
}

fn start(s: &Store<'_>, path: &str, req: &Value) -> Result<Value, String> {
    let session = field(req, "sessionId")?;
    check_session(s, path, session)?;
    let id = field(req, "id")?;
    let revision = field(req, "revision")?;
    s.check_page_revision(id, revision)?;
    let rights: Rights = serde_json::from_value(req["rights"].clone()).map_err(|_| REQUEST)?;
    let name: String = s
        .conn
        .query_row(
            "SELECT name FROM plugin_studio_pages WHERE workspace_id=?1 AND id=?2",
            params![s.workspace, id],
            |r| r.get(0),
        )
        .map_err(storage)?;
    let lease = Lease {
        grant: Uuid::new_v4().to_string(),
        id: id.into(),
        name,
        revision: revision.into(),
        session: session.into(),
        rights,
        selection: vec![],
        scope: vec![],
        errors: vec![],
    };
    let nonce = Uuid::new_v4().to_string();
    let token = issue_collab_preview(page_html(s, id)?, &nonce).ok_or(LIMIT)?;
    author::detach(s, session)?;
    lease.save(s, true)?;
    Ok(json!({"grantId":lease.grant,"token":token,"nonce":nonce}))
}

pub(in crate::plugin_studio) fn desktop(db: &Db, path: &str, req: Value) -> Result<Value, String> {
    let op = field(&req, "op")?;
    let expected = field(&req, "workspaceId")?;
    in_workspace(db, path, true, |s| {
        if s.workspace != expected {
            return Err(WORKSPACE.into());
        }
        prepare(s)?;
        if op.starts_with("author") {
            return author::desktop(s, op, &req);
        }
        if op == "start" {
            return start(s, path, &req);
        }
        let grant = field(&req, "grantId")?;
        let session = field(&req, "sessionId")?;
        if op == "stop" {
            s.conn
                .execute(
                    "DELETE FROM web_leases WHERE workspace=?1 AND session=?2 AND grant_id=?3",
                    params![s.workspace, session, grant],
                )
                .map_err(storage)?;
            return Ok(Value::Null);
        }
        let mut lease = Lease::load(s, path, session)?;
        if grant != lease.grant {
            return Err(FORBIDDEN.into());
        }
        let args = &req["args"];
        let snapshot = || state::request(s, &lease.id, "page", &json!({"action":"snapshot"}));
        match op {
            "sync" => {
                s.conn
                    .execute(
                        "UPDATE web_leases SET expires=unixepoch()+90 WHERE grant_id=?1",
                        [grant],
                    )
                    .map_err(storage)?;
                let pending = lease.pending(s)?;
                let proposal = if pending["kind"] == "patch" || pending["status"] == "pending" {
                    pending
                } else {
                    Value::Null
                };
                let log = state::request(s, &lease.id, "desktop", &json!({"action":"log"}))?;
                let mut result = json!({"proposal":proposal,"log":log,"errors":lease.errors});
                if args.get("stateRev").is_none()
                    || log
                        .as_array()
                        .and_then(|a| a.first())
                        .is_some_and(|entry| entry["stateRev"] != args["stateRev"])
                {
                    result["snapshot"] = snapshot()?;
                }
                Ok(result)
            }
            "snapshot" => snapshot(),
            "patch" => {
                state::request(
                    s,
                    &lease.id,
                    "page",
                    &json!({"action":"patch",
                    "operationId":args["operationId"],"ops":args["ops"]}),
                )?;
                snapshot()
            }
            "undo" => state::request(
                s,
                &lease.id,
                "desktop",
                &json!({"action":"undo",
                "operationId":args["operationId"],"targetId":args["targetId"]}),
            ),
            "selection" => {
                let keys: Vec<String> =
                    serde_json::from_value(args["keys"].clone()).map_err(|_| REQUEST)?;
                if keys.len() > 100 || keys.iter().any(|k| k.is_empty() || k.len() > 128) {
                    return Err(LIMIT.into());
                }
                lease.selection = keys;
                lease.save(s, false)?;
                Ok(Value::Null)
            }
            "scope" if lease.rights.selected_only && lease.scope.is_empty() => {
                if args["keys"] != json!(lease.selection) || lease.selection.is_empty() {
                    return Err(CONFLICT.into());
                }
                lease.scope = lease.selection.clone();
                lease.save(s, false)?;
                Ok(Value::Null)
            }
            "errors" => {
                let message = field(args, "message")?
                    .chars()
                    .take(512)
                    .collect::<String>();
                if !lease.errors.contains(&message) && lease.errors.len() < 20 {
                    lease.errors.push(message);
                    lease.save(s, false)?;
                }
                Ok(Value::Null)
            }
            "review" => {
                let proposal = lease.pending(s)?;
                if proposal["status"] != "pending"
                    || proposal["proposalId"] != field(args, "proposalId")?
                {
                    return Err(CONFLICT.into());
                }
                Ok(json!({"html":lease.draft_html(s)?}))
            }
            "decide" => lease.decide(s, args),
            _ => Err(REQUEST.into()),
        }
    })
}
