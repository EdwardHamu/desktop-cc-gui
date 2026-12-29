use super::*;

fn ui(db: &Db, path: &str, op: &str, mut req: Value) -> Result<Value, String> {
    req["action"] = json!("webCollab");
    req["workspaceId"] = json!("w");
    req["panelId"] = json!("panel");
    req["op"] = json!(op);
    desktop_request(db, path, req)
}

fn list(db: &Db, path: &str) -> Value {
    desktop_request(db, path, json!({"action":"webList","workspaceId":"w"})).unwrap()
}

#[test]
fn first_turn_creates_in_empty_workspace_without_a_session_row_or_a_script_run() {
    let (_scratch, db, path) = fixture();
    let desk = |op: &str, req| ui(&db, &path, op, req);
    let pi = |session: &str, run: &str, req| web_agent_request(&db, &path, "w", session, run, req);
    desk(
        "authorBind",
        json!({"runId":"first","mode":"create","id":""}),
    )
    .unwrap();
    let context = json!({"action":"context"});
    assert!(pi("other", "unrelated", context.clone()).is_err());
    assert!(desk("authorSync", json!({})).unwrap()["sessionId"].is_null());
    let ctx = pi("native", "first", context.clone()).unwrap();
    assert_eq!(ctx["mode"], "create");
    assert_eq!(ctx["rights"]["source"], false);
    let grant = &ctx["grantId"];
    for action in [
        "read",
        "history",
        "state",
        "errors",
        "authorDecide",
        "patch",
        "rollback",
    ] {
        assert!(pi("native", "first", json!({"action":action,"grantId":grant})).is_err());
    }
    let create =
        json!({"action":"create","grantId":grant,"name":"Demo","html":"<script>one()</script>"});
    assert!(pi("other", "first", create.clone()).is_err());
    let draft = pi("native", "first", create).unwrap();
    assert_eq!(draft["status"], "draft");
    let sync = desk("authorSync", json!({})).unwrap();
    assert_eq!(sync["sessionId"], "native");
    assert_eq!(sync["proposal"]["draftId"], draft["draftId"]);
    assert!(list(&db, &path).as_array().unwrap().is_empty());
    let edit =
        json!({"action":"edit","grantId":grant,"edits":[{"oldText":"one()","newText":"two()"}]});
    let next = pi("native", "second", edit).unwrap();
    let decide = |id: &Value| desk("authorDecide", json!({"draftId":id,"accept":true}));
    assert_eq!(decide(&draft["draftId"]).unwrap_err(), CONFLICT);
    let id = &next["draftId"];
    assert_eq!(
        desk("authorRead", json!({"draftId":id})).unwrap(),
        json!({"html":"<script>two()</script>"})
    );
    let publish = pi(
        "native",
        "second",
        json!({"action":"publish","grantId":grant,"draftId":id}),
    )
    .unwrap();
    assert_eq!(publish["status"], "pending");
    assert_eq!(list(&db, &path), json!([]));
    let saved = decide(id).unwrap();
    assert_eq!(saved["status"], "applied");
    assert_eq!(decide(id).unwrap(), saved);
    assert_eq!(list(&db, &path).as_array().unwrap().len(), 1);
    assert_eq!(
        pi(
            "native",
            "third",
            json!({"action":"receipt","grantId":grant,"operationId":id})
        )
        .unwrap()["status"],
        "applied"
    );
    assert_eq!(
        pi("native", "third", json!({"action":"read","grantId":grant})).unwrap()["html"],
        "<script>two()</script>"
    );
    desk("authorStop", json!({})).unwrap();
    assert!(pi("native", "third", context).is_err());
    assert!(desk("authorBind", json!({"runId":"late","mode":"create"})).is_err());
}

#[test]
fn saved_edit_is_pinned_and_late_approval_cannot_overwrite_manual_work() {
    let (_scratch, db, path) = fixture();
    let page=desktop_request(&db,&path,json!({"action":"webSave","workspaceId":"w","id":null,"revision":null,"name":"Board","html":"A"})).unwrap();
    ui(
        &db,
        &path,
        "authorBind",
        json!({"mode":"edit","runId":"first","id":page["id"],"revision":page["revision"]}),
    )
    .unwrap();
    attach_author_session(&db, "w", "first", "native").unwrap();
    let pi = |req| web_agent_request(&db, &path, "w", "native", "after clarification", req);
    let ctx = pi(json!({"action":"context"})).unwrap();
    let g = &ctx["grantId"];
    assert_eq!(ctx["id"], page["id"]);
    assert!(pi(json!({"action":"create","name":"unrelated","html":"C","grantId":g})).is_err());
    assert!(pi(json!({"action":"read","version":"old","grantId":g})).is_err());
    let draft =
        pi(json!({"action":"edit","edits":[{"oldText":"A","newText":"B"}],"grantId":g})).unwrap();
    assert_eq!(list(&db, &path)[0]["revision"], page["revision"]);
    let updated=desktop_request(&db,&path,json!({"action":"webSave","workspaceId":"w","id":page["id"],"revision":page["revision"],"name":"Manual","html":"C"})).unwrap();
    assert_eq!(
        ui(
            &db,
            &path,
            "authorDecide",
            json!({"accept":true,"draftId":draft["draftId"]})
        )
        .unwrap_err(),
        CONFLICT
    );
    assert_eq!(
        pi(json!({"action":"read","grantId":g})).unwrap_err(),
        CONFLICT
    );
    assert_eq!(list(&db, &path)[0]["revision"], updated["revision"]);
}

#[test]
fn editor_buffer_is_a_copy_and_rejected_changes_never_persist() {
    let (_scratch, db, path) = fixture();
    let desk = |op: &str, req| ui(&db, &path, op, req);
    let pi = |req| web_agent_request(&db, &path, "w", "native", "run", req);
    desk("authorBind",json!({"mode":"edit","id":"not-a-target","revision":"old","name":"Local","html":"unsaved","runId":"run"})).unwrap();
    let ctx = pi(json!({"action":"context"})).unwrap();
    let g = &ctx["grantId"];
    let edit =
        json!({"action":"edit","grantId":g,"edits":[{"oldText":"unsaved","newText":"copy"}]});
    let draft = pi(edit.clone()).unwrap();
    assert_eq!(
        desk("authorSync", json!({})).unwrap()["proposal"]["kind"],
        "create"
    );
    desk(
        "authorDecide",
        json!({"draftId":draft["draftId"],"accept":false}),
    )
    .unwrap();
    assert_eq!(list(&db, &path), json!([]));
    let next = pi(edit).unwrap();
    let result = desk(
        "authorDecide",
        json!({"draftId":next["draftId"],"accept":true}),
    )
    .unwrap();
    assert_ne!(result["pageId"], "not-a-target");
    let change =
        pi(json!({"action":"edit","grantId":g,"edits":[{"oldText":"copy","newText":"next"}]}))
            .unwrap();
    let updated = desk(
        "authorDecide",
        json!({"draftId":change["draftId"],"accept":true}),
    )
    .unwrap();
    assert_eq!(updated["pageId"], result["pageId"]);
    assert_ne!(updated["revision"], result["revision"]);
    assert_eq!(list(&db, &path).as_array().unwrap().len(), 1);
    db.0.lock()
        .execute("UPDATE temp.studio_authors SET expires=0", [])
        .unwrap();
    assert!(pi(json!({"action":"context"})).is_err());
}
