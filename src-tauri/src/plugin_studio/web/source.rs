//! Published HTML versions only. The caller owns authorization, base revision
//! checks and the transaction. A proposal must not change the page or its data.
use super::*;

const MAX_HISTORY: usize = 10;
const MAX_HISTORY_BYTES: usize = 32 * 1024 * 1024;
const MAX_READ: usize = 16 * 1024;
const MAX_EXCERPT: usize = 2048;

// Called after checking the expected revision and before replacing the page.
// Keep the newest contiguous history within both limits, in the same transaction.
pub(super) fn archive(store: &Store<'_>, id: &str) -> Result<(), String> {
    store
        .conn
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS plugin_studio_page_versions(
                seq INTEGER PRIMARY KEY,
                workspace_id TEXT NOT NULL, page_id TEXT NOT NULL,
                revision TEXT NOT NULL, name TEXT NOT NULL,
                bytes INTEGER NOT NULL, html TEXT NOT NULL,
                UNIQUE(workspace_id,page_id,revision),
                FOREIGN KEY(workspace_id,page_id)
                    REFERENCES plugin_studio_pages(workspace_id,id) ON DELETE CASCADE
            )",
        )
        .map_err(storage)?;
    let inserted = store
        .conn
        .execute(
            "INSERT INTO plugin_studio_page_versions(workspace_id,page_id,revision,name,bytes,html)
             SELECT workspace_id,id,revision,name,length(CAST(html AS BLOB)),html
             FROM plugin_studio_pages WHERE workspace_id=?1 AND id=?2",
            params![store.workspace, id],
        )
        .map_err(storage)?;
    if inserted == 0 {
        return Err(MISSING.into());
    }
    store
        .conn
        .execute(
            "WITH ranked AS (
                SELECT seq,row_number() OVER newest AS pos,sum(bytes) OVER newest AS total
                FROM plugin_studio_page_versions WHERE workspace_id=?1 AND page_id=?2
                WINDOW newest AS (ORDER BY seq DESC)
             )
             DELETE FROM plugin_studio_page_versions
             WHERE seq IN (SELECT seq FROM ranked WHERE pos>?3 OR total>?4)",
            params![store.workspace, id, MAX_HISTORY, MAX_HISTORY_BYTES],
        )
        .map_err(storage)?;
    Ok(())
}

// Reads also work on legacy installations and read-only connections before
// the very first update. Do not create the history table just to query it.
fn has_history(store: &Store<'_>) -> Result<bool, String> {
    store
        .conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema
             WHERE type='table' AND name='plugin_studio_page_versions')",
            [],
            |row| row.get(0),
        )
        .map_err(storage)
}

fn history(store: &Store<'_>, id: &str) -> Result<Value, String> {
    if !has_history(store)? {
        return Ok(json!([]));
    }
    let mut stmt = store
        .conn
        .prepare(
            "SELECT revision,name,bytes FROM plugin_studio_page_versions
             WHERE workspace_id=?1 AND page_id=?2 ORDER BY seq DESC",
        )
        .map_err(storage)?;
    let versions = stmt
        .query_map(params![store.workspace, id], |row| {
            let revision: String = row.get(0)?;
            let name: String = row.get(1)?;
            let bytes: usize = row.get(2)?;
            Ok(json!({ "revision": revision, "name": name, "bytes": bytes }))
        })
        .map_err(storage)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(storage)?;
    Ok(Value::Array(versions))
}

struct Source {
    revision: String,
    name: String,
    html: String,
}

fn load(store: &Store<'_>, id: &str, version: Option<&str>) -> Result<Source, String> {
    let row = |r: &rusqlite::Row<'_>| {
        Ok(Source {
            revision: r.get(0)?,
            name: r.get(1)?,
            html: r.get(2)?,
        })
    };
    // A reader can pin the revision from its first chunk even if a newer
    // version gets published between reads. Never fall back to a different one.
    let current = store
        .conn
        .query_row(
            "SELECT revision,name,html FROM plugin_studio_pages
             WHERE workspace_id=?1 AND id=?2 AND (?3 IS NULL OR revision=?3)",
            params![store.workspace, id, version],
            row,
        )
        .optional()
        .map_err(storage)?;
    if let Some(source) = current {
        return Ok(source);
    }
    if version.is_none() || !has_history(store)? {
        return Err(MISSING.into());
    }
    store
        .conn
        .query_row(
            "SELECT revision,name,html FROM plugin_studio_page_versions
             WHERE workspace_id=?1 AND page_id=?2 AND revision=?3",
            params![store.workspace, id, version],
            row,
        )
        .optional()
        .map_err(storage)?
        .ok_or_else(|| MISSING.into())
}

fn string<'a>(req: &'a Value, key: &str) -> Result<&'a str, String> {
    req[key].as_str().ok_or_else(|| REQUEST.into())
}

fn number(req: &Value, key: &str, default: usize) -> Result<usize, String> {
    match req.get(key) {
        None => Ok(default),
        Some(n) => usize::try_from(n.as_u64().ok_or(REQUEST)?).map_err(|_| REQUEST.into()),
    }
}

fn prefix(text: &str, budget: usize) -> &str {
    let mut end = text.len().min(budget);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn read(source: Source, req: &Value) -> Result<Value, String> {
    let html = &source.html;
    let mut offset = number(req, "offset", 0)?;
    let limit = number(req, "limit", 8192)?;
    if !html.is_char_boundary(offset) || limit == 0 {
        return Err(REQUEST.into());
    }
    if limit > MAX_READ {
        return Err(LIMIT.into());
    }
    let mut found = true;
    if let Some(query) = req.get("query") {
        let query = query.as_str().filter(|q| !q.is_empty()).ok_or(REQUEST)?;
        if query.len() > MAX_READ {
            return Err(LIMIT.into());
        }
        if let Some(index) = html[offset..].find(query) {
            offset += index;
        } else {
            offset = html.len();
            found = false;
        }
    }
    let chunk = prefix(&html[offset..], limit);
    let end = offset + chunk.len();
    let truncated = end < html.len();
    if truncated && chunk.is_empty() {
        // A byte budget smaller than the next scalar cannot advance the cursor.
        return Err(LIMIT.into());
    }
    Ok(json!({
        "name": source.name, "revision": source.revision, "bytes": html.len(),
        "offset": offset, "html": chunk, "found": found,
        "nextOffset": truncated.then_some(end), "truncated": truncated
    }))
}

pub(super) fn request(store: &Store<'_>, id: &str, req: &Value) -> Result<Value, String> {
    match string(req, "action")? {
        "history" => history(store, id),
        "read" => {
            let version = req
                .get("version")
                .map(|_| string(req, "version"))
                .transpose()?;
            read(load(store, id, version)?, req)
        }
        "diff" => {
            let old = load(store, id, Some(string(req, "version")?))?;
            let current = load(store, id, None)?;
            Ok(diff(&old.html, &current.html))
        }
        _ => Err(REQUEST.into()),
    }
}

// This is one enclosing replacement, not a line diff. A minified 10 MiB
// one-liner must not cause quadratic work or an unbounded tool response.
pub(super) fn diff(before: &str, after: &str) -> Value {
    let common = before
        .bytes()
        .zip(after.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    let offset = prefix(before, common).len();
    let removed = &before[offset..];
    let added = &after[offset..];
    let suffix: usize = removed
        .chars()
        .rev()
        .zip(added.chars().rev())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum();
    let removed = &removed[..removed.len() - suffix];
    let added = &added[..added.len() - suffix];
    json!({
        "offset": offset, "beforeBytes": before.len(), "afterBytes": after.len(),
        "removedBytes": removed.len(), "addedBytes": added.len(),
        "before": prefix(removed, MAX_EXCERPT), "after": prefix(added, MAX_EXCERPT),
        "truncated": removed.len() > MAX_EXCERPT || added.len() > MAX_EXCERPT
    })
}

pub(super) fn propose(
    store: &Store<'_>,
    id: &str,
    req: &Value,
) -> Result<(String, String), String> {
    match string(req, "action")? {
        "create" => {
            let mut name = string(req, "name")?.to_owned();
            let html = string(req, "html")?;
            if !normalize(&mut name, 60) {
                return Err(REQUEST.into());
            }
            if html.len() > MAX_STUDIO_HTML_BYTES {
                return Err(LIMIT.into());
            }
            Ok((name, html.to_owned()))
        }
        "rollback" => {
            let old = load(store, id, Some(string(req, "version")?))?;
            Ok((old.name, old.html))
        }
        "edit" => {
            let page = load(store, id, None)?;
            Ok((page.name, edit_html(page.html, req)?))
        }
        _ => Err(REQUEST.into()),
    }
}

pub(super) fn read_html(
    name: String,
    revision: String,
    html: String,
    req: &Value,
) -> Result<Value, String> {
    read(
        Source {
            revision,
            name,
            html,
        },
        req,
    )
}

pub(super) fn edit_html(mut html: String, req: &Value) -> Result<String, String> {
    let edits = req["edits"].as_array().ok_or(REQUEST)?;
    if !(1..=100).contains(&edits.len()) {
        return Err(REQUEST.into());
    }
    for edit in edits {
        let old = string(edit, "oldText")?;
        let new = string(edit, "newText")?;
        if old.is_empty() || edit.as_object().ok_or(REQUEST)?.len() != 2 {
            return Err(REQUEST.into());
        }
        let start = html.find(old).ok_or(CONFLICT)?;
        // rfind also catches overlapping matches, e.g. "aa" in "aaa".
        if html.rfind(old) != Some(start) {
            return Err(CONFLICT.into());
        }
        if html.len() - old.len() + new.len() > MAX_STUDIO_HTML_BYTES {
            return Err(LIMIT.into());
        }
        html.replace_range(start..start + old.len(), new);
    }
    Ok(html)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db(html: &str) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE plugin_studio_pages(
                 workspace_id TEXT,id TEXT,name TEXT,revision TEXT,html TEXT,
                 PRIMARY KEY(workspace_id,id)
             );",
        )
        .unwrap();
        db.execute(
            "INSERT INTO plugin_studio_pages VALUES('w','p','页','v0',?1)",
            [html],
        )
        .unwrap();
        db
    }

    fn store(conn: &Connection) -> Store<'_> {
        Store {
            conn,
            workspace: "w",
        }
    }

    #[test]
    fn history_is_transactional_scoped_and_rollback_only_proposes() {
        let db = db("旧\0🧪");
        let s = store(&db);
        let versions = || request(&s, "p", &json!({"action":"history"})).unwrap();
        assert_eq!(versions(), json!([]));
        assert!(!has_history(&s).unwrap());
        let tx = db.unchecked_transaction().unwrap();
        archive(&store(&tx), "p").unwrap();
        tx.rollback().unwrap();
        assert_eq!(versions(), json!([]));

        archive(&s, "p").unwrap();
        db.execute_batch(
            "UPDATE plugin_studio_pages SET name='new',revision='v1',html='new';
             INSERT INTO plugin_studio_pages VALUES('other','p','x','v1','x');
             INSERT INTO plugin_studio_pages VALUES('w','other','x','v1','x');",
        )
        .unwrap();
        assert_eq!(versions(), json!([{"revision":"v0","name":"页","bytes":8}]));
        let rollback = json!({"action":"rollback","version":"v0"});
        let other = Store {
            conn: &db,
            workspace: "other",
        };
        assert_eq!(propose(&other, "p", &rollback).unwrap_err(), MISSING);
        assert_eq!(propose(&s, "other", &rollback).unwrap_err(), MISSING);
        assert_eq!(
            propose(&s, "p", &rollback).unwrap(),
            ("页".to_owned(), "旧\0🧪".to_owned())
        );
        let old = request(&s, "p", &json!({"action":"read","version":"v0"})).unwrap();
        assert_eq!(old["html"], "旧\0🧪");
        let delta = request(&s, "p", &json!({"action":"diff","version":"v0"})).unwrap();
        assert_eq!(delta, diff("旧\0🧪", "new"));
        db.execute("DELETE FROM plugin_studio_pages WHERE workspace_id='w'", [])
            .unwrap();
        assert_eq!(versions(), json!([]));
        assert_eq!(propose(&s, "p", &rollback).unwrap_err(), MISSING);
    }

    #[test]
    fn newest_history_is_bounded_by_both_count_and_bytes() {
        let db = db("x");
        let s = store(&db);
        for i in 1..=MAX_HISTORY + 2 {
            archive(&s, "p").unwrap();
            db.execute(
                "UPDATE plugin_studio_pages SET revision=?1",
                [format!("v{i}")],
            )
            .unwrap();
        }
        let versions = history(&s, "p").unwrap();
        assert_eq!(versions.as_array().unwrap().len(), MAX_HISTORY);
        assert_eq!(versions[0]["revision"], format!("v{}", MAX_HISTORY + 1));
        assert_eq!(versions[MAX_HISTORY - 1]["revision"], "v2");
        // Model a nearly full page history without allocating many MiB in SQLite.
        db.execute(
            "UPDATE plugin_studio_page_versions SET bytes=?1",
            [MAX_STUDIO_HTML_BYTES],
        )
        .unwrap();
        archive(&s, "p").unwrap();
        let versions = history(&s, "p").unwrap();
        let kept = (MAX_HISTORY_BYTES - 1) / MAX_STUDIO_HTML_BYTES;
        assert_eq!(versions.as_array().unwrap().len(), 1 + kept);
        assert_eq!(versions[0]["bytes"], 1);
    }

    #[test]
    fn byte_reads_are_resumable_and_search_never_leaks_a_miss() {
        let html = "x🧪汉字\r\n🧪";
        let db = db(html);
        let s = store(&db);
        for limit in 4..=html.len() {
            let mut joined = String::new();
            let mut offset = 0;
            loop {
                let req = json!({"action":"read","limit":limit,"offset":offset,"version":"v0"});
                let part = request(&s, "p", &req).unwrap();
                let chunk = part["html"].as_str().unwrap();
                assert!(chunk.len() <= limit);
                joined.push_str(chunk);
                if part["nextOffset"].is_null() {
                    break;
                }
                let next = part["nextOffset"].as_u64().unwrap();
                assert!(next > offset);
                offset = next;
            }
            assert_eq!(joined, html);
        }
        let get = |req| request(&s, "p", &req);
        let hit = get(json!({"action":"read","query":"🧪","offset":5})).unwrap();
        assert_eq!(hit["offset"], html.len() - 4);
        assert_eq!(hit["html"], "🧪");
        let miss = get(json!({"action":"read","query":"missing"})).unwrap();
        assert_eq!(miss["found"], false);
        assert_eq!(miss["html"], "");
        assert!(get(json!({"action":"read","offset":2})).is_err());
        assert!(get(json!({"action":"read","offset":1,"limit":3})).is_err());
        assert!(get(json!({"action":"read","limit":MAX_READ+1})).is_err());
        assert!(get(json!({"action":"read","version":null})).is_err());
        assert!(get(json!({"action":"read","version":"expired"})).is_err());
    }

    #[test]
    fn exact_edits_are_sequential_unique_and_never_persist_a_partial_result() {
        let db = db("aaa🧪");
        let s = store(&db);
        let create = json!({"action":"create","name":" 文 ","html":"\n"});
        assert_eq!(
            propose(&s, "p", &create).unwrap(),
            ("文".to_owned(), "\n".to_owned())
        );
        let apply = |edits| propose(&s, "p", &json!({"action":"edit","edits":edits}));
        let first = json!({"oldText":"🧪","newText":"汉字"});
        assert_eq!(
            apply(json!([first,{"oldText":"汉字","newText":"!"}]))
                .unwrap()
                .1,
            "aaa!"
        );
        for old in ["aa", "", "🧪"] {
            assert!(apply(json!([first,{"oldText":old,"newText":"?"}])).is_err());
        }
        assert!(apply(json!([])).is_err());
        assert_eq!(load(&s, "p", None).unwrap().html, "aaa🧪");
        assert!(!has_history(&s).unwrap());
    }

    #[test]
    fn long_lines_respect_byte_limits_for_read_edit_and_diff() {
        let line = format!("{}🧪", "x".repeat(MAX_STUDIO_HTML_BYTES - 4));
        let db = db(&line);
        let s = store(&db);
        let tail = json!({"action":"read","offset":MAX_STUDIO_HTML_BYTES-4});
        assert_eq!(request(&s, "p", &tail).unwrap()["html"], "🧪");
        let grow = json!({"action":"edit","edits":[{"oldText":"🧪","newText":"🧪!"}]});
        assert_eq!(propose(&s, "p", &grow).unwrap_err(), LIMIT);
        let delta = diff("🧪", &line);
        assert_eq!(delta["addedBytes"], MAX_STUDIO_HTML_BYTES - 4);
        assert_eq!(delta["after"].as_str().unwrap().len(), MAX_EXCERPT);
        assert_eq!(delta["truncated"], true);
        let unicode = diff("汉🧪!", "汉🧫!");
        assert_eq!(unicode["offset"], 3);
        assert_eq!(unicode["before"], "🧪");
        assert_eq!(unicode["after"], "🧫");
        assert_eq!(diff("abc", "abc")["removedBytes"], 0);
    }
}
