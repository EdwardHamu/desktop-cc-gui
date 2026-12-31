use super::*;

struct Room {
    _scratch: Scratch,
    db: Db,
    path: String,
    page: Value,
}

impl Room {
    fn new() -> Self {
        let (scratch, db, path) = fixture();
        db.0.lock().execute(
            "INSERT INTO sessions(engine, session_id, workspace_path, file_path, file_size, file_mtime_ms)
             VALUES('pi','local',?1,'page.jsonl',0,0)",[&path]).unwrap();
        let page=desktop_request(&db,&path,json!({
            "action":"webSave","workspaceId":"w","id":null,"revision":null,"name":"Board","html":"<p>A</p>"
        })).unwrap();
        Self {
            _scratch: scratch,
            db,
            path,
            page,
        }
    }

    fn start(&self, limited: bool) -> Value {
        desktop_request(&self.db,&self.path,json!({
            "action":"webCollab","workspaceId":"w","sessionId":"local","op":"start",
            "id":self.page["id"],"revision":self.page["revision"],
            "rights":{"read":true,"write":true,"source":true,"suggest":true,"diagnostics":false,"selectedOnly":limited}
        })).unwrap()["grantId"].clone()
    }

    fn ui(&self, g: &Value, op: &str, args: Value) -> Result<Value, String> {
        desktop_request(
            &self.db,
            &self.path,
            json!({"action":"webCollab","workspaceId":"w","sessionId":"local",
            "op":op,"grantId":g,"args":args}),
        )
    }
    fn pi(&self, g: &Value, mut req: Value) -> Result<Value, String> {
        req["grantId"] = g.clone();
        web_agent_request(&self.db, &self.path, "w", "local", "run", req)
    }
}

fn put(id: &str, key: &str, rev: u64) -> Value {
    json!({"operationId":id,"ops":[{"op":"set","key":key,"expectedKeyRev":rev,"value":id}]})
}

#[test]
fn pi_handoff_never_replays_a_lost_receipt_or_inherits_a_replaced_grant() {
    let room = Room::new();
    let grant = room.start(false);
    let mut patch = put("once", "a", 0);
    patch["action"] = json!("patch");
    patch["grantId"] = grant.clone();
    let send =
        |run: &str, request| web_agent_request(&room.db, &room.path, "w", "local", run, request);
    // The mutation commits but the pipe carrying the receipt is lost.
    let committed = send("old", patch.clone()).unwrap();
    let receipt = send(
        "next",
        json!({"action":"receipt","grantId":grant,"operationId":"once"}),
    )
    .unwrap();
    assert_eq!(committed["action"], "patch");
    assert_eq!(committed["status"], "applied");
    assert_eq!(committed["stateRev"], 1);
    let mut expected = committed;
    expected["action"] = json!("receipt");
    assert_eq!(receipt, expected);
    let replacement = room.start(false);
    assert_ne!(replacement, grant);
    patch["operationId"] = json!("late");
    patch["ops"][0]["key"] = json!("b");
    assert!(send("next", patch).is_err());
    let state = room.pi(&replacement, json!({"action":"state"})).unwrap();
    assert_eq!(state["values"], json!({"a":"once"}));
    assert_eq!(state["stateRev"], 1);
}

#[test]
fn web_collab_scope_is_fixed_and_leases_never_follow_a_session_or_page_change() {
    let room = Room::new();
    let g = room.start(true);
    let read = json!({"action":"state"});
    assert_eq!(room.pi(&g, read.clone()).unwrap_err(), FORBIDDEN);
    assert_eq!(
        room.pi(&g, json!({"action":"errors"})).unwrap_err(),
        FORBIDDEN
    );
    for (op, key) in [("selection", "a"), ("scope", "a"), ("selection", "b")] {
        room.ui(&g, op, json!({"keys":[key]})).unwrap();
    }
    assert!(room.ui(&g, "scope", json!({"keys":["b"]})).is_err());
    room.ui(&g, "patch", put("one", "a", 0)).unwrap();
    room.ui(&g, "patch", put("two", "b", 0)).unwrap();
    assert_eq!(
        room.pi(&g, read.clone()).unwrap()["values"],
        json!({"a":"one"})
    );
    assert_eq!(
        room.pi(&g, json!({"action":"state","keys":["b"]}))
            .unwrap_err(),
        FORBIDDEN
    );
    let mut patch = put("three", "b", 2);
    patch["action"] = json!("patch");
    assert_eq!(room.pi(&g, patch).unwrap_err(), FORBIDDEN);
    assert!(web_agent_request(
        &room.db,
        &room.path,
        "w",
        "other",
        "run",
        json!({"action":"context"})
    )
    .is_err());
    assert!(web_agent_request(
        &room.db,
        &room.path,
        "other",
        "local",
        "run",
        json!({"action":"context"})
    )
    .is_err());
    let next = room.start(false);
    assert!(room.ui(&g, "snapshot", Value::Null).is_err());
    room.ui(&g, "stop", Value::Null).unwrap();
    assert!(room.pi(&g, read.clone()).is_err());
    assert_eq!(room.pi(&next, read.clone()).unwrap()["values"]["b"], "two");
    room.ui(&next, "stop", Value::Null).unwrap();
    assert!(room.pi(&next, read).is_err());
}

#[test]
fn web_collab_pending_delete_rechecks_versions_and_does_not_block_page() {
    let room = Room::new();
    let g = room.start(false);
    let mut req = put("one", "a", 0);
    req["action"] = json!("patch");
    let first = room.pi(&g, req.clone()).unwrap();
    assert_eq!(room.pi(&g, req).unwrap(), first);
    let delete = json!({"action":"patch","operationId":"del","ops":[{"op":"delete","key":"a","expectedKeyRev":1}]});
    let pending = room.pi(&g, delete.clone()).unwrap();
    assert_eq!(pending["status"], "pending");
    assert_eq!(room.pi(&g, delete).unwrap(), pending);
    let sync = room.ui(&g, "sync", json!({})).unwrap();
    assert_eq!(sync["snapshot"]["values"]["a"], "one");
    assert_eq!(sync["proposal"]["proposalId"], pending["proposalId"]);
    room.ui(&g, "patch", put("two", "a", 1)).unwrap();
    let decide = |accept: bool| {
        room.ui(
            &g,
            "decide",
            json!({"proposalId":pending["proposalId"],"accept":accept}),
        )
    };
    assert_eq!(decide(true).unwrap_err(), CONFLICT);
    assert_eq!(decide(false).unwrap()["status"], "rejected");
    assert_eq!(
        room.pi(&g, json!({"action":"receipt","operationId":"del"}))
            .unwrap()["status"],
        "rejected"
    );
    assert_eq!(
        room.ui(&g, "snapshot", Value::Null).unwrap()["values"]["a"],
        "two"
    );
}

#[test]
fn web_collab_publish_requires_desktop_and_reauthorization_and_preserves_data() {
    let mut room = Room::new();
    let g = room.start(false);
    room.ui(&g, "patch", put("one", "a", 0)).unwrap();
    let draft = room
        .pi(
            &g,
            json!({"action":"edit","edits":[{"oldText":"A","newText":"B"}]}),
        )
        .unwrap();
    assert_eq!(draft["status"], "draft");
    let pending = room
        .pi(&g, json!({"action":"publish","draftId":draft["draftId"]}))
        .unwrap();
    let proposal = &pending["proposalId"];
    assert_eq!(
        room.pi(&g, json!({"action":"read"})).unwrap()["html"],
        "<p>A</p>"
    );
    assert_eq!(
        room.ui(&g, "review", json!({"proposalId":proposal}))
            .unwrap()["html"],
        "<p>B</p>"
    );
    let decision = json!({"proposalId":proposal,"accept":true});
    assert!(room
        .pi(&g, json!({"action":"decide","args":decision}))
        .is_err());
    let result = room.ui(&g, "decide", decision).unwrap();
    assert_eq!(
        room.pi(&g, json!({"action":"state"})).unwrap_err(),
        CONFLICT
    );
    let old = room.page["revision"].clone();
    room.page["revision"] = result["revision"].clone();
    let new = room.start(false);
    assert_eq!(
        room.pi(&new, json!({"action":"history"})).unwrap()["history"][0]["revision"],
        old
    );
    assert_eq!(
        room.pi(&new, json!({"action":"receipt","operationId":proposal}))
            .unwrap()["status"],
        "applied"
    );
    assert_eq!(
        room.pi(&new, json!({"action":"state"})).unwrap()["values"]["a"],
        "one"
    );
}
