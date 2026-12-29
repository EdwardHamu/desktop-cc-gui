//! Per-page state. The caller pins the registration, page and authorization in
//! one transaction (IMMEDIATE for writes) and must roll it back on any error.
use super::*;
use sha2::{Digest, Sha256};

const MAX_STATE: usize = 1024 * 1024;
const MAX_UNDO: usize = 4 * MAX_STATE;
const MAX_KEYS: usize = 100;

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS plugin_studio_page_keys(
        workspace_id TEXT NOT NULL, page_id TEXT NOT NULL, key TEXT NOT NULL,
        key_rev INTEGER NOT NULL, value TEXT, bytes INTEGER NOT NULL,
        PRIMARY KEY(workspace_id,page_id,key),
        FOREIGN KEY(workspace_id,page_id) REFERENCES plugin_studio_pages(workspace_id,id)
            ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS plugin_studio_page_log(
        workspace_id TEXT NOT NULL, page_id TEXT NOT NULL, operation_id TEXT NOT NULL,
        actor TEXT NOT NULL, state_rev INTEGER NOT NULL, fingerprint BLOB NOT NULL,
        keys_json TEXT NOT NULL, inverse TEXT NOT NULL, inverse_bytes INTEGER NOT NULL,
        PRIMARY KEY(workspace_id,page_id,operation_id),
        UNIQUE(workspace_id,page_id,state_rev),
        FOREIGN KEY(workspace_id,page_id) REFERENCES plugin_studio_pages(workspace_id,id)
            ON DELETE CASCADE
    );";

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    State {
        keys: Option<Vec<String>>,
        cursor: Option<String>,
        limit: Option<usize>,
    },
    Snapshot {},
    Patch {
        operation_id: String,
        ops: Vec<Edit>,
    },
    Undo {
        operation_id: String,
        target_id: String,
    },
    Receipt {
        operation_id: String,
    },
    Log {},
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Edit {
    Set {
        key: String,
        expected_key_rev: u64,
        value: Value,
    },
    Delete {
        key: String,
        expected_key_rev: u64,
    },
}

fn valid(s: &str) -> bool {
    s.len() <= 128 && !s.trim().is_empty() && !s.chars().any(char::is_control)
}

struct Page<'a> {
    conn: &'a Connection,
    workspace: &'a str,
    id: &'a str,
    rev: u64,
}

pub(super) fn request(
    store: &Store<'_>,
    id: &str,
    actor: &str,
    req: &Value,
) -> Result<Value, String> {
    let action: Action = Action::deserialize(req).map_err(|_| REQUEST)?;
    if actor != "desktop" && matches!(action, Action::Log {} | Action::Undo { .. }) {
        return Err(FORBIDDEN.into());
    }
    let conn = store.conn;
    let workspace = store.workspace;
    if matches!(action, Action::Patch { .. } | Action::Undo { .. }) {
        conn.execute_batch(SCHEMA).map_err(storage)?;
    }
    // Reads must also work on a read-only connection before the very first patch.
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='plugin_studio_page_log')",
        [], |row| row.get(0),
    ).map_err(storage)?;
    let rev = if exists {
        conn.query_row(
            "SELECT coalesce(max(state_rev),0) FROM plugin_studio_page_log
             WHERE workspace_id=?1 AND page_id=?2",
            params![workspace, id],
            |row| row.get(0),
        )
        .map_err(storage)?
    } else {
        0
    };
    let page = Page {
        conn,
        workspace,
        id,
        rev,
    };
    match action {
        Action::State {
            keys,
            cursor,
            limit,
        } => {
            let limit = limit.unwrap_or(50);
            if !(1..=MAX_KEYS).contains(&limit)
                || cursor.as_deref().is_some_and(|s| !valid(s))
                || keys.as_ref().is_some_and(|ks| {
                    ks.len() > MAX_KEYS || ks.iter().any(|k| !valid(k)) || cursor.is_some()
                })
                || req.get("keys").is_some_and(Value::is_null)
            {
                return Err(REQUEST.into());
            }
            page.read(keys, cursor.as_deref().unwrap_or(""), limit)
        }
        Action::Snapshot {} => page.read(None, "", usize::MAX),
        Action::Log {} => page.log(),
        Action::Receipt { operation_id } => {
            let result = page.lookup(&operation_id, actor, None)?;
            Ok(result.unwrap_or_else(|| {
                json!({
                    "status":"unknown", "operationId":operation_id, "actor":actor,
                    "stateRev":0, "keys":[]
                })
            }))
        }
        Action::Patch { operation_id, ops } => page.apply(&operation_id, actor, req, || Ok(ops)),
        Action::Undo {
            operation_id,
            target_id,
        } => page.apply(&operation_id, actor, req, || page.inverse(&target_id)),
    }
}

fn applied(id: &str, actor: &str, rev: u64, keys: &[String]) -> Value {
    json!({
        "status":"applied", "operationId":id, "actor":actor,
        "stateRev":rev, "keys":keys
    })
}

impl Page<'_> {
    fn read(&self, keys: Option<Vec<String>>, cursor: &str, limit: usize) -> Result<Value, String> {
        let mut values = json!({});
        let mut revisions = serde_json::Map::new();
        let mut next = None;
        if self.rev == 0 {
            for key in keys.unwrap_or_default() {
                revisions.insert(key, json!(0));
            }
        } else {
            // A missing key has revision zero. SQL NULL is a tombstone; JSON
            // null is stored as the text "null" and remains a present value.
            let (sql, filter, count) = match keys {
                Some(keys) => (
                    "SELECT k.value,coalesce(s.key_rev,0),s.value FROM json_each(?3) k
                     LEFT JOIN plugin_studio_page_keys s
                       ON s.workspace_id=?1 AND s.page_id=?2 AND s.key=k.value LIMIT ?4",
                    serde_json::to_string(&keys).map_err(|_| REQUEST)?,
                    keys.len(),
                ),
                None => (
                    "SELECT key,key_rev,value FROM plugin_studio_page_keys
                     WHERE workspace_id=?1 AND page_id=?2 AND key>?3 ORDER BY key LIMIT ?4",
                    cursor.to_owned(),
                    limit,
                ),
            };
            let mut stmt = self.conn.prepare(sql).map_err(storage)?;
            let fetch = if count == usize::MAX {
                -1
            } else {
                count as i64 + 1
            };
            let mut rows = stmt
                .query(params![self.workspace, self.id, filter, fetch])
                .map_err(storage)?;
            let mut last = None;
            while let Some(row) = rows.next().map_err(storage)? {
                if revisions.len() == count {
                    next = last;
                    break;
                }
                let key: String = row.get(0).map_err(storage)?;
                let rev: u64 = row.get(1).map_err(storage)?;
                let raw: Option<String> = row.get(2).map_err(storage)?;
                if let Some(raw) = raw {
                    values[&key] = serde_json::from_str(&raw).map_err(|_| STORAGE)?;
                }
                revisions.insert(key.clone(), json!(rev));
                last = Some(key);
            }
        }
        Ok(json!({"stateRev":self.rev, "values":values, "revisions":revisions, "nextCursor":next}))
    }

    fn lookup(&self, id: &str, actor: &str, hash: Option<&[u8]>) -> Result<Option<Value>, String> {
        if !valid(id) {
            return Err(REQUEST.into());
        }
        if self.rev == 0 {
            return Ok(None);
        }
        let row: Option<(String, u64, String, Vec<u8>)> = self
            .conn
            .query_row(
                "SELECT actor,state_rev,keys_json,fingerprint FROM plugin_studio_page_log
             WHERE workspace_id=?1 AND page_id=?2 AND operation_id=?3",
                params![self.workspace, self.id, id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(storage)?;
        let Some((owner, rev, keys, saved)) = row else {
            return Ok(None);
        };
        if owner != actor || hash.is_some_and(|h| h != saved.as_slice()) {
            return if hash.is_some() {
                Err(CONFLICT.into())
            } else {
                Ok(None)
            };
        }
        let keys: Vec<String> = serde_json::from_str(&keys).map_err(|_| STORAGE)?;
        Ok(Some(applied(id, actor, rev, &keys)))
    }

    fn log(&self) -> Result<Value, String> {
        let mut log = vec![];
        if self.rev != 0 {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT operation_id,actor,state_rev,keys_json FROM plugin_studio_page_log
                 WHERE workspace_id=?1 AND page_id=?2 ORDER BY state_rev DESC",
                )
                .map_err(storage)?;
            let mut rows = stmt
                .query(params![self.workspace, self.id])
                .map_err(storage)?;
            while let Some(row) = rows.next().map_err(storage)? {
                let id: String = row.get(0).map_err(storage)?;
                let actor: String = row.get(1).map_err(storage)?;
                let rev: u64 = row.get(2).map_err(storage)?;
                let keys: String = row.get(3).map_err(storage)?;
                let keys: Vec<String> = serde_json::from_str(&keys).map_err(|_| STORAGE)?;
                log.push(applied(&id, &actor, rev, &keys));
            }
        }
        Ok(Value::Array(log))
    }

    fn inverse(&self, target: &str) -> Result<Vec<Edit>, String> {
        if !valid(target) {
            return Err(REQUEST.into());
        }
        let raw: String = self
            .conn
            .query_row(
                "SELECT inverse FROM plugin_studio_page_log
             WHERE workspace_id=?1 AND page_id=?2 AND operation_id=?3",
                params![self.workspace, self.id, target],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage)?
            .ok_or(MISSING)?;
        serde_json::from_str(&raw).map_err(|_| STORAGE.into())
    }

    fn apply(
        &self,
        id: &str,
        actor: &str,
        req: &Value,
        prepare: impl FnOnce() -> Result<Vec<Edit>, String>,
    ) -> Result<Value, String> {
        let mut canonical = req.clone();
        canonical.sort_all_objects();
        let digest = Sha256::digest(serde_json::to_vec(&canonical).map_err(|_| REQUEST)?);
        let hash: &[u8] = &digest;
        // Check replays before evaluating the target of an undo: the original
        // operation may already have expired even though its undo is retained.
        if let Some(receipt) = self.lookup(id, actor, Some(hash))? {
            return Ok(receipt);
        }
        let edits = prepare()?;
        if !(1..=MAX_KEYS).contains(&edits.len()) {
            return Err(REQUEST.into());
        }
        let rev = self.rev + 1;
        let mut keys = Vec::new();
        let mut inverse = Vec::new();
        let mut changes = Vec::new();
        let mut used: usize = self
            .conn
            .query_row(
                "SELECT coalesce(sum(bytes),0)+1 FROM plugin_studio_page_keys
             WHERE workspace_id=?1 AND page_id=?2",
                params![self.workspace, self.id],
                |row| row.get(0),
            )
            .map_err(storage)?;
        let mut get = self
            .conn
            .prepare(
                "SELECT key_rev,value,bytes FROM plugin_studio_page_keys
             WHERE workspace_id=?1 AND page_id=?2 AND key=?3",
            )
            .map_err(storage)?;
        for edit in edits {
            let (key, expected, value) = match edit {
                Edit::Set {
                    key,
                    expected_key_rev,
                    value,
                } => {
                    let raw = serde_json::to_string(&value).map_err(|_| REQUEST)?;
                    (key, expected_key_rev, Some(raw))
                }
                Edit::Delete {
                    key,
                    expected_key_rev,
                } => (key, expected_key_rev, None),
            };
            if !valid(&key) || keys.contains(&key) {
                return Err(REQUEST.into());
            }
            let (current, prior, cost): (u64, Option<String>, usize) = get
                .query_row(params![self.workspace, self.id, key], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .optional()
                .map_err(storage)?
                .unwrap_or_default();
            if current != expected {
                return Err(CONFLICT.into());
            }
            // Charge compact JSON object bytes, including escaped keys and
            // separators. Even a tombstone pays for its key, bounding churn.
            let size = serde_json::to_string(&key).map_err(|_| REQUEST)?.len()
                + 2
                + value.as_ref().map_or(0, String::len);
            used = used - cost + size;
            keys.push(key.clone());
            changes.push((value, size));
            inverse.push(match prior {
                Some(raw) => Edit::Set {
                    key,
                    expected_key_rev: rev,
                    value: serde_json::from_str(&raw).map_err(|_| STORAGE)?,
                },
                None => Edit::Delete {
                    key,
                    expected_key_rev: rev,
                },
            });
        }
        // Validate the final size, not the order of mutations within the batch.
        if used > MAX_STATE {
            return Err(LIMIT.into());
        }
        let mut put = self
            .conn
            .prepare(
                "INSERT INTO plugin_studio_page_keys(workspace_id,page_id,key,key_rev,value,bytes)
             VALUES(?1,?2,?3,?4,?5,?6)
             ON CONFLICT(workspace_id,page_id,key) DO UPDATE SET
                key_rev=excluded.key_rev,value=excluded.value,bytes=excluded.bytes",
            )
            .map_err(storage)?;
        for (key, (value, size)) in keys.iter().zip(changes) {
            put.execute(params![self.workspace, self.id, key, rev, value, size])
                .map_err(storage)?;
        }
        let undo = serde_json::to_string(&inverse).map_err(|_| STORAGE)?;
        self.conn.execute(
            "INSERT INTO plugin_studio_page_log
             (workspace_id,page_id,operation_id,actor,state_rev,fingerprint,keys_json,inverse,inverse_bytes)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![self.workspace, self.id, id, actor, rev, hash,
                serde_json::to_string(&keys).map_err(|_| STORAGE)?, undo, undo.len()],
        ).map_err(storage)?;
        // The newest inverse always fits (at most one page + 100 edit headers).
        // Thus the latest log row also serves as the durable revision counter.
        self.conn
            .execute(
                "DELETE FROM plugin_studio_page_log WHERE rowid IN (
                SELECT rid FROM (
                    SELECT rowid AS rid, row_number() OVER recent AS pos,
                           sum(inverse_bytes) OVER recent AS total
                    FROM plugin_studio_page_log WHERE workspace_id=?1 AND page_id=?2
                    WINDOW recent AS (ORDER BY state_rev DESC)
                ) WHERE pos>?3 OR total>?4
            )",
                params![self.workspace, self.id, MAX_LOGS, MAX_UNDO],
            )
            .map_err(storage)?;
        Ok(applied(id, actor, rev, &keys))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE plugin_studio_pages(workspace_id TEXT, id TEXT,
                PRIMARY KEY(workspace_id,id));
             INSERT INTO plugin_studio_pages VALUES ('w','p'),('w','other'),('x','p');",
        )
        .unwrap();
        conn
    }

    fn run(conn: &Connection, actor: &str, req: Value) -> Result<Value, String> {
        let tx = conn.unchecked_transaction().unwrap();
        let outcome = request(
            &Store {
                conn: &tx,
                workspace: "w",
            },
            "p",
            actor,
            &req,
        )?;
        tx.commit().unwrap();
        Ok(outcome)
    }

    fn put(id: &str, key: &str, rev: usize, value: Value) -> Value {
        json!({"action":"patch", "operationId":id, "ops":[
            {"op":"set","key":key,"expectedKeyRev":rev,"value":value}
        ]})
    }

    #[test]
    fn keyed_reads_paging_conflicts_and_tombstones() {
        let conn = fixture();
        let page = |req| run(&conn, "page", req);
        let pi = |req| run(&conn, "pi:s", req);
        let keys = json!({"action":"state","keys":["a","b","missing"]});
        assert_eq!(
            pi(keys.clone()).unwrap()["revisions"],
            json!({"a":0,"b":0,"missing":0})
        );
        page(put("one", "a", 0, Value::Null)).unwrap();
        pi(put("two", "b", 0, json!(2))).unwrap();
        let first = pi(json!({"action":"state","limit":1})).unwrap();
        assert_eq!(first["values"], json!({"a":null}));
        assert_eq!(first["nextCursor"], "a");
        let second = pi(json!({"action":"state","limit":1,"cursor":"a"})).unwrap();
        assert_eq!(second["values"], json!({"b":2}));
        assert!(second["nextCursor"].is_null());

        let mut batch = put("mixed", "a", 1, json!("new"));
        batch["ops"]
            .as_array_mut()
            .unwrap()
            .push(json!({"op":"delete","key":"b","expectedKeyRev":0}));
        assert_eq!(pi(batch).unwrap_err(), CONFLICT);
        assert_eq!(
            page(keys.clone()).unwrap()["values"],
            json!({"a":null,"b":2})
        );
        page(json!({"action":"patch","operationId":"remove","ops":[
            {"op":"delete","key":"a","expectedKeyRev":1}
        ]}))
        .unwrap();
        assert_eq!(pi(put("stale", "a", 0, json!(3))).unwrap_err(), CONFLICT);
        assert_eq!(
            pi(keys).unwrap(),
            json!({
                "values":{"b":2},"revisions":{"a":3,"b":2,"missing":0},"stateRev":3,"nextCursor":null
            })
        );
        assert_eq!(
            page(json!({"action":"state","keys":[]})).unwrap()["values"],
            json!({})
        );
        let undo = json!({"action":"undo","operationId":"back","targetId":"remove"});
        assert_eq!(pi(undo.clone()).unwrap_err(), FORBIDDEN);
        let restored = run(&conn, "desktop", undo.clone()).unwrap();
        assert_eq!(run(&conn, "desktop", undo).unwrap(), restored);
        assert_eq!(
            page(json!({"action":"snapshot"})).unwrap()["values"],
            json!({"a":null,"b":2})
        );
        assert_eq!(
            run(
                &conn,
                "desktop",
                json!({"action":"undo","operationId":"late","targetId":"one"})
            )
            .unwrap_err(),
            CONFLICT
        );
    }

    #[test]
    fn replays_bind_actor_and_content_and_cascade_with_page() {
        let conn = fixture();
        let patch = put("first", "a", 0, json!({"a":1,"b":2}));
        let applied = run(&conn, "pi:s", patch.clone()).unwrap();
        let receipt = json!({"action":"receipt","operationId":"first"});
        let reordered = put("first", "a", 0, json!({"b":2,"a":1}));
        assert_eq!(run(&conn, "pi:s", reordered).unwrap(), applied);
        assert_eq!(run(&conn, "pi:s", receipt.clone()).unwrap(), applied);
        assert_eq!(
            run(&conn, "pi:s", put("first", "a", 1, json!(1))).unwrap_err(),
            CONFLICT
        );
        for actor in ["page", "pi:t"] {
            assert_eq!(run(&conn, actor, patch.clone()).unwrap_err(), CONFLICT);
            assert_eq!(
                run(&conn, actor, receipt.clone()).unwrap(),
                json!({
                    "operationId":"first","status":"unknown","stateRev":0,"keys":[],"actor":actor
                })
            );
            assert_eq!(
                run(&conn, actor, json!({"action":"log"})).unwrap_err(),
                FORBIDDEN
            );
        }
        for (workspace, id) in [("w", "other"), ("x", "p")] {
            let store = Store {
                conn: &conn,
                workspace,
            };
            assert_eq!(
                request(&store, id, "pi:s", &receipt).unwrap()["status"],
                "unknown"
            );
            request(&store, id, "pi:s", &patch).unwrap();
        }
        conn.execute(
            "DELETE FROM plugin_studio_pages WHERE workspace_id='w' AND id='p'",
            [],
        )
        .unwrap();
        for table in ["plugin_studio_page_keys", "plugin_studio_page_log"] {
            let n: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 2);
        }
    }

    #[test]
    fn quota_validation_and_failed_journal_insert_are_atomic() {
        let conn = fixture();
        let page = |req| run(&conn, "page", req);
        let mut bad = put("bad", "a", 0, json!(1));
        let op = bad["ops"][0].clone();
        for ops in [vec![], vec![op.clone(); 2], vec![op; 101]] {
            bad["ops"] = json!(ops);
            assert_eq!(page(bad.clone()).unwrap_err(), REQUEST);
        }
        assert_eq!(
            page(put("bad", &"🧪".repeat(33), 0, json!(1))).unwrap_err(),
            REQUEST
        );
        let exact = "x".repeat(MAX_STATE - 8);
        page(put("full", "a", 0, json!(exact))).unwrap();
        assert_eq!(page(put("overflow", "b", 0, json!(1))).unwrap_err(), LIMIT);
        let mut swap = put("swap", "b", 0, json!(1));
        swap["ops"]
            .as_array_mut()
            .unwrap()
            .push(json!({"op":"delete","key":"a","expectedKeyRev":1}));
        page(swap).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail BEFORE INSERT ON plugin_studio_page_log
             BEGIN SELECT RAISE(ABORT,'rollback'); END;",
        )
        .unwrap();
        assert_eq!(page(put("fail", "b", 2, json!(3))).unwrap_err(), STORAGE);
        let after = page(json!({"action":"snapshot"})).unwrap();
        assert_eq!(after["stateRev"], 2);
        assert_eq!(after["values"], json!({"b":1}));
    }

    #[test]
    fn bounded_journal_preserves_revision_and_expires_receipts() {
        let conn = fixture();
        for n in 0..=MAX_LOGS {
            run(&conn, "page", put(&n.to_string(), "a", n, json!(n))).unwrap();
        }
        let log = run(&conn, "desktop", json!({"action":"log"})).unwrap();
        assert_eq!(log.as_array().unwrap().len(), MAX_LOGS);
        assert_eq!(log[0]["stateRev"], MAX_LOGS + 1);
        let old = run(&conn, "page", json!({"action":"receipt","operationId":"0"})).unwrap();
        assert_eq!(old["status"], "unknown");
        assert_eq!(
            run(&conn, "page", put("0", "a", 0, json!(0))).unwrap_err(),
            CONFLICT
        );
    }
}
