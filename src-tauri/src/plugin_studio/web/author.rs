//! Direct authoring before a first native session or even a page exists.
//! This is intentionally not a collaboration lease: it can only see the
//! current source, never diagnostics, page records, history or other pages.
//! Only the desktop can save, and preview is a separate ordinary webRun.
use super::*;

const SCHEMA: &str = "
    CREATE TEMP TABLE IF NOT EXISTS studio_authors(
        workspace TEXT NOT NULL, panel TEXT PRIMARY KEY, run TEXT UNIQUE, session TEXT,
        expires INTEGER NOT NULL, meta TEXT, base TEXT, draft TEXT,
        UNIQUE(workspace, session)
    );
    DELETE FROM studio_authors WHERE expires <= unixepoch();";

#[derive(Serialize, Deserialize)]
struct Author {
    grant: String,
    // Null for a new page or a private, unsaved editor buffer. Never infer
    // an overwrite target from a model request or a page with the same name.
    saved: Option<Value>,
    name: String,
    proposal: Option<Value>,
    last: Option<Value>,
}

fn key<'a>(v: &'a Value, field: &str) -> Result<&'a str, String> {
    v[field]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 256)
        .ok_or(REQUEST.into())
}

fn exists(conn: &Connection) -> Result<bool, String> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name='studio_authors')",
        [],|r|r.get(0)).map_err(storage)
}

// The launch ID is supplied by the same desktop send that registered the
// intent. The native ID comes only from the authenticated private Pi bridge.
fn attach(conn: &Connection, workspace: &str, run: &str, session: &str) -> Result<(), String> {
    if session.is_empty() || run.is_empty() {
        return Err(FORBIDDEN.into());
    }
    conn.execute(
        "UPDATE temp.studio_authors SET session=?3 WHERE workspace=?1 AND run=?2
         AND session IS NULL AND meta IS NOT NULL AND expires>unixepoch()",
        params![workspace, run, session],
    )
    .map_err(storage)?;
    Ok(())
}

pub(crate) fn attach_author_session(
    db: &Db,
    workspace: &str,
    run: &str,
    session: &str,
) -> Result<(), String> {
    let conn = db.0.lock();
    if exists(&conn)? {
        attach(&conn, workspace, run, session)?
    }
    Ok(())
}

pub(super) fn detach(s: &Store<'_>, session: &str) -> Result<(), String> {
    if exists(s.conn)? {
        s.conn
            .execute(
                "DELETE FROM temp.studio_authors WHERE workspace=?1 AND session=?2",
                params![s.workspace, session],
            )
            .map_err(storage)?;
    }
    Ok(())
}

fn bind(s: &Store<'_>, panel: &str, req: &Value) -> Result<Value, String> {
    let run = key(req, "runId")?;
    let mut name = String::new();
    let mut saved = None;
    let mut base = None;
    match key(req, "mode")? {
        "create" if req.get("html").is_none() && req["id"].as_str().unwrap_or("").is_empty() => {}
        "edit" if req.get("html").is_some() => {
            let html = req["html"]
                .as_str()
                .filter(|h| !h.trim().is_empty())
                .ok_or(REQUEST)?;
            if html.len() > MAX_STUDIO_HTML_BYTES {
                return Err(LIMIT.into());
            }
            base = Some(html);
            name = req["name"]
                .as_str()
                .unwrap_or("")
                .trim()
                .chars()
                .take(60)
                .collect();
            if name.is_empty() {
                name = "Untitled".into()
            }
        }
        "edit" => {
            let id = key(req, "id")?;
            let revision = key(req, "revision")?;
            s.check_page_revision(id, revision)?;
            name = s
                .conn
                .query_row(
                    "SELECT name FROM plugin_studio_pages WHERE workspace_id=?1 AND id=?2",
                    params![s.workspace, id],
                    |r| r.get(0),
                )
                .map_err(storage)?;
            saved = Some(json!({"id":id,"revision":revision,"name":name}));
        }
        _ => return Err(REQUEST.into()),
    }
    let author = Author {
        grant: Uuid::new_v4().to_string(),
        saved,
        name,
        proposal: None,
        last: None,
    };
    // A failed launch can be retried while still waiting for its native ID.
    // A closed panel has a short-lived tombstone so a late bind cannot revive it.
    let count = s
        .conn
        .execute(
            "INSERT INTO temp.studio_authors(workspace,panel,run,expires,meta,base)
         VALUES(?1,?2,?3,unixepoch()+90,?4,?5)
         ON CONFLICT(panel) DO UPDATE SET run=excluded.run,expires=excluded.expires,
             meta=excluded.meta,base=excluded.base
         WHERE workspace=excluded.workspace AND meta IS NOT NULL AND session IS NULL",
            params![s.workspace, panel, run, author.encode()?, base],
        )
        .map_err(storage)?;
    if count != 1 {
        return Err(FORBIDDEN.into());
    }
    Ok(Value::Null)
}

impl Author {
    fn encode(&self) -> Result<String, String> {
        serde_json::to_string(self).map_err(|_| STORAGE.into())
    }

    fn load(s: &Store<'_>, panel: &str) -> Result<(Self, Option<String>), String> {
        let (meta, session): (String, Option<String>) = s
            .conn
            .query_row(
                "SELECT meta,session FROM temp.studio_authors WHERE workspace=?1 AND panel=?2
             AND meta IS NOT NULL AND expires>unixepoch()",
                params![s.workspace, panel],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(storage)?
            .ok_or(FORBIDDEN)?;
        let author: Self = serde_json::from_str(&meta).map_err(|_| STORAGE)?;
        if let Some(page) = &author.saved {
            s.check_page_revision(key(page, "id")?, key(page, "revision")?)?;
        }
        Ok((author, session))
    }

    fn persist(&self, s: &Store<'_>, panel: &str) -> Result<(), String> {
        s.conn
            .execute(
                "UPDATE temp.studio_authors SET meta=?2 WHERE panel=?1",
                params![panel, self.encode()?],
            )
            .map_err(storage)?;
        Ok(())
    }

    fn source(&self, s: &Store<'_>, panel: &str, latest: bool) -> Result<String, String> {
        if latest && self.proposal.is_some() {
            return s
                .conn
                .query_row(
                    "SELECT draft FROM temp.studio_authors WHERE panel=?1",
                    [panel],
                    |r| r.get(0),
                )
                .map_err(storage);
        }
        if let Some(page) = &self.saved {
            return s
                .conn
                .query_row(
                    "SELECT html FROM plugin_studio_pages WHERE workspace_id=?1 AND id=?2",
                    params![s.workspace, key(page, "id")?],
                    |r| r.get(0),
                )
                .map_err(storage);
        }
        s.conn
            .query_row(
                "SELECT coalesce(base,'') FROM temp.studio_authors WHERE panel=?1",
                [panel],
                |r| r.get(0),
            )
            .map_err(storage)
    }

    fn name(&self) -> &str {
        self.proposal
            .as_ref()
            .and_then(|p| p["name"].as_str())
            .unwrap_or(&self.name)
    }

    fn revision(&self) -> &str {
        self.saved
            .as_ref()
            .and_then(|p| p["revision"].as_str())
            .unwrap_or(&self.grant)
    }

    fn propose(&mut self, s: &Store<'_>, panel: &str, req: &Value) -> Result<Value, String> {
        if self
            .proposal
            .as_ref()
            .is_some_and(|p| p["status"] == "pending")
        {
            return Err(CONFLICT.into());
        }
        let base = self.source(s, panel, false)?;
        let (name, html) = if req["action"] == "create" {
            if !base.is_empty() || self.proposal.is_some() {
                return Err(FORBIDDEN.into());
            }
            source::propose(s, "", req)?
        } else {
            let current = if self.proposal.is_some() {
                self.source(s, panel, true)?
            } else {
                base.clone()
            };
            if current.is_empty() {
                return Err(FORBIDDEN.into());
            }
            (self.name().to_string(), source::edit_html(current, req)?)
        };
        if html.trim().is_empty() {
            return Err(REQUEST.into());
        }
        let draft = Uuid::new_v4().to_string();
        let diff = source::diff(&base, &html);
        self.proposal = Some(
            json!({"kind":if self.saved.is_some() {"edit"} else {"create"},
            "name":name,"draftId":draft,"status":"draft","diff":diff}),
        );
        s.conn
            .execute(
                "UPDATE temp.studio_authors SET draft=?2 WHERE panel=?1",
                params![panel, html],
            )
            .map_err(storage)?;
        self.persist(s, panel)?;
        Ok(json!({"status":"draft","draftId":draft,"diff":diff,"desktopReview":true}))
    }

    fn decide(&mut self, s: &Store<'_>, panel: &str, req: &Value) -> Result<Value, String> {
        let id = key(req, "draftId")?;
        if let Some(last) = &self.last {
            if last["draftId"] == id {
                if last["accept"] != req["accept"] {
                    return Err(CONFLICT.into());
                }
                return Ok(last.clone());
            }
        }
        self.match_draft(id)?;
        let accept = req["accept"].as_bool().ok_or(REQUEST)?;
        let mut result = json!({"status":"rejected","operationId":id,"draftId":id,"accept":accept});
        if accept {
            let html = self.source(s, panel, true)?;
            let target = self.saved.as_ref().unwrap_or(&Value::Null);
            s.ensure_pages()?;
            let page = s.page_save(
                target["id"].clone(),
                target["revision"].clone(),
                self.name().into(),
                html,
            )?;
            self.saved =
                Some(json!({"id":page["id"],"revision":page["revision"],"name":page["name"]}));
            self.name = key(&page, "name")?.into();
            result["status"] = json!("applied");
            result["pageId"] = page["id"].clone();
            result["pageName"] = page["name"].clone();
            result["revision"] = page["revision"].clone();
        }
        self.last = Some(result.clone());
        self.proposal = None;
        s.conn.execute("UPDATE temp.studio_authors SET draft=NULL,base=CASE WHEN ?2 THEN NULL ELSE base END WHERE panel=?1",
            params![panel,accept]).map_err(storage)?;
        self.persist(s, panel)?;
        Ok(result)
    }

    fn match_draft(&self, id: &str) -> Result<(), String> {
        if !self.proposal.as_ref().is_some_and(|p| p["draftId"] == id) {
            return Err(CONFLICT.into());
        }
        Ok(())
    }

    fn request(&mut self, s: &Store<'_>, panel: &str, req: &Value) -> Result<Value, String> {
        let has_source = !self.name().is_empty();
        let draft = self.proposal.as_ref().map(|p| &p["draftId"]);
        match key(req, "action")? {
            "catalog" | "context" => Ok(
                json!({"authoring":true,"mode":if has_source {"edit"}else{"create"},
                "rights":{"source":has_source,"suggest":true,"read":false,"write":false,"diagnostics":false},
                "draftId":draft,"revision":self.revision(),
                "next":if has_source {"read or edit the current source; drafts appear for desktop review automatically"}
                    else {"create one HTML draft for desktop review"}}),
            ),
            "read" if has_source => {
                let revision = draft.and_then(Value::as_str).unwrap_or(self.revision());
                if req.get("version").is_some_and(|v| v != revision) {
                    return Err(CONFLICT.into());
                }
                source::read_html(
                    self.name().into(),
                    revision.into(),
                    self.source(s, panel, true)?,
                    req,
                )
            }
            "create" | "edit" => self.propose(s, panel, req),
            "publish" => {
                let id = key(req, "draftId")?;
                self.match_draft(id)?;
                self.proposal.as_mut().ok_or(CONFLICT)?["status"] = json!("pending");
                self.proposal.as_mut().ok_or(CONFLICT)?["proposalId"] = json!(id);
                self.persist(s, panel)?;
                Ok(json!({"status":"pending","proposalId":id,"operationId":id}))
            }
            "receipt" => {
                let id = key(req, "operationId")?;
                if let Some(last) = &self.last {
                    if last["operationId"] == id {
                        return Ok(last.clone());
                    }
                }
                let status = if self.match_draft(id).is_ok() {
                    "pending"
                } else {
                    "unknown"
                };
                Ok(json!({"status":status,"operationId":id}))
            }
            _ => Err(FORBIDDEN.into()),
        }
    }
}

pub(super) fn agent(
    s: &Store<'_>,
    session: &str,
    run: &str,
    req: &Value,
    grant: Option<&Value>,
) -> Result<Option<Value>, String> {
    if !exists(s.conn)? {
        return Ok(None);
    }
    attach(s.conn, s.workspace, run, session)?;
    let panel:Option<String>=s.conn.query_row(
        "SELECT panel FROM temp.studio_authors WHERE workspace=?1 AND session=?2 AND expires>unixepoch()",
        params![s.workspace,session],|r|r.get(0)).optional().map_err(storage)?;
    let Some(panel) = panel else { return Ok(None) };
    let (mut author, _) = Author::load(s, &panel)?;
    let action = key(req, "action")?;
    if !matches!(action, "context" | "catalog")
        && grant.and_then(Value::as_str) != Some(author.grant.as_str())
    {
        return Err(FORBIDDEN.into());
    }
    let mut data = author.request(s, &panel, req)?;
    data["web"] = json!(1);
    data["action"] = json!(action);
    data["grantId"] = json!(author.grant);
    data["baseRevision"] = json!(author.revision());
    data["id"] = author
        .saved
        .as_ref()
        .map(|p| p["id"].clone())
        .unwrap_or_else(|| json!(author.grant));
    data["name"] = json!(author.name());
    Ok(Some(data))
}

pub(super) fn desktop(s: &Store<'_>, op: &str, req: &Value) -> Result<Value, String> {
    let panel = key(req, "panelId")?;
    s.conn.execute_batch(SCHEMA).map_err(storage)?;
    match op {
        "authorBind" => return bind(s, panel, req),
        "authorStop" => {
            s.conn.execute(
                "INSERT INTO temp.studio_authors(workspace,panel,expires) VALUES(?1,?2,unixepoch()+90)
                 ON CONFLICT(panel) DO UPDATE SET meta=NULL,base=NULL,draft=NULL,session=NULL,run=NULL,
                 expires=excluded.expires WHERE workspace=excluded.workspace",
                params![s.workspace,panel]).map_err(storage)?;
            return Ok(Value::Null);
        }
        _ => {}
    }
    let (mut author, session) = Author::load(s, panel)?;
    match op {
        "authorSync" => {
            s.conn
                .execute(
                    "UPDATE temp.studio_authors SET expires=unixepoch()+90 WHERE panel=?1",
                    [panel],
                )
                .map_err(storage)?;
            Ok(
                json!({"sessionId":session,"proposal":author.proposal,"saved":author.saved,"grantId":author.grant}),
            )
        }
        "authorRead" => {
            author.match_draft(key(req, "draftId")?)?;
            Ok(json!({"html":author.source(s,panel,true)?}))
        }
        "authorDecide" => author.decide(s, panel, req),
        _ => Err(REQUEST.into()),
    }
}
