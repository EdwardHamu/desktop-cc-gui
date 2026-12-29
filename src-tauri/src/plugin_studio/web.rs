//! Freeform pages are independent of declarative apps. Ordinary previews
//! never receive the collaboration bridge or a grant to saved data.
pub(crate) mod author;
pub(crate) mod collab;
mod source;
mod state;
use super::*;
use crate::preview_protocol::{issue_studio_preview, MAX_STUDIO_HTML_BYTES};

const MAX_PAGES: usize = 16;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    WebList {},
    WebRead {
        id: String,
    },
    WebSave {
        // Required even for creation. Option<String> would accept omitted keys.
        id: Value,
        revision: Value,
        name: String,
        html: String,
    },
    WebDelete {
        id: String,
        revision: String,
    },
    WebRun {
        html: String,
    },
}

pub(super) fn desktop(db: &Db, path: &str, mut request: Value) -> Result<Value, String> {
    use Request::*;
    let Some(Value::String(expected)) = request
        .as_object_mut()
        .and_then(|o| o.remove("workspaceId"))
    else {
        return Err(REQUEST.into());
    };
    let op: Request = serde_json::from_value(request).map_err(|_| REQUEST)?;
    let write = matches!(op, WebSave { .. } | WebDelete { .. });
    in_workspace(db, path, write, |store| {
        if store.workspace != expected {
            return Err(WORKSPACE.into());
        }
        // Lazy DDL. A run never needs the table, not even a schema lookup.
        if matches!(op, WebSave { .. }) {
            store.ensure_pages()?;
        } else if !matches!(op, WebRun { .. })
            && !store
                .conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema
                 WHERE type='table' AND name='plugin_studio_pages')",
                    [],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(storage)?
        {
            return match op {
                WebList {} => Ok(json!([])),
                _ => Err(MISSING.into()),
            };
        }
        match op {
            WebList {} => store.page_list(),
            WebRead { id } => store
                .conn
                .query_row(
                    "SELECT name,revision,html FROM plugin_studio_pages
                     WHERE workspace_id=?1 AND id=?2",
                    params![store.workspace, id],
                    |row| {
                        let name: String = row.get(0)?;
                        let revision: String = row.get(1)?;
                        let html: String = row.get(2)?;
                        Ok(json!({ "id": id, "name": name, "revision": revision, "html": html }))
                    },
                )
                .optional()
                .map_err(storage)?
                .ok_or_else(|| MISSING.into()),
            WebSave {
                id,
                revision,
                name,
                html,
            } => store.page_save(id, revision, name, html),
            WebDelete { id, revision } => {
                store.check_page_revision(&id, &revision)?;
                store
                    .conn
                    .execute(
                        "DELETE FROM plugin_studio_pages WHERE workspace_id=?1 AND id=?2",
                        params![store.workspace, id],
                    )
                    .map_err(storage)?;
                Ok(Value::Null)
            }
            WebRun { html } => {
                let token = issue_studio_preview(html).ok_or(LIMIT)?;
                Ok(json!({ "token": token }))
            }
        }
    })
}

impl Store<'_> {
    fn ensure_pages(&self) -> Result<(), String> {
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS plugin_studio_pages(
                    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                    id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    revision TEXT NOT NULL,
                    html TEXT NOT NULL,
                    PRIMARY KEY(workspace_id,id)
                )",
            )
            .map_err(storage)
    }

    fn page_list(&self) -> Result<Value, String> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT id,name,revision FROM plugin_studio_pages
                 WHERE workspace_id=?1 ORDER BY name,id",
            )
            .map_err(storage)?;
        let pages = stmt
            .query_map([self.workspace], |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                let revision: String = row.get(2)?;
                Ok(json!({ "id": id, "name": name, "revision": revision }))
            })
            .map_err(storage)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(storage)?;
        Ok(Value::Array(pages))
    }

    // in_workspace's IMMEDIATE transaction holds the writer lock from before
    // the registration, quota and revision checks until the mutation commits.
    fn check_page_revision(&self, id: &str, expected: &str) -> Result<(), String> {
        let revision: String = self
            .conn
            .query_row(
                "SELECT revision FROM plugin_studio_pages WHERE workspace_id=?1 AND id=?2",
                params![self.workspace, id],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage)?
            .ok_or(MISSING)?;
        if revision != expected {
            return Err(CONFLICT.into());
        }
        Ok(())
    }

    fn page_save(
        &self,
        id: Value,
        expected: Value,
        mut name: String,
        html: String,
    ) -> Result<Value, String> {
        if !normalize(&mut name, 60) {
            return Err(REQUEST.into());
        }
        if html.len() > MAX_STUDIO_HTML_BYTES {
            return Err(LIMIT.into());
        }
        let revision = Uuid::new_v4().to_string();
        let id = match (id, expected) {
            (Value::Null, Value::Null) => {
                let count: usize = self
                    .conn
                    .query_row(
                        "SELECT count(*) FROM plugin_studio_pages WHERE workspace_id=?1",
                        [self.workspace],
                        |r| r.get(0),
                    )
                    .map_err(storage)?;
                if count >= MAX_PAGES {
                    return Err(LIMIT.into());
                }
                let id = Uuid::new_v4().to_string();
                self.conn
                    .execute(
                        "INSERT INTO plugin_studio_pages(workspace_id,id,name,revision,html)
                         VALUES(?1,?2,?3,?4,?5)",
                        params![self.workspace, id, name, revision, html],
                    )
                    .map_err(storage)?;
                id
            }
            (Value::String(id), Value::String(expected)) => {
                self.check_page_revision(&id, &expected)?;
                source::archive(self, &id)?;
                self.conn
                    .execute(
                        "UPDATE plugin_studio_pages SET name=?3,revision=?4,html=?5
                         WHERE workspace_id=?1 AND id=?2",
                        params![self.workspace, id, name, revision, html],
                    )
                    .map_err(storage)?;
                id
            }
            _ => return Err(REQUEST.into()),
        };
        Ok(json!({ "id": id, "name": name, "revision": revision, "html": html }))
    }
}
