use super::*;

fn create() -> Value {
    json!({
        "action":"webSave", "workspaceId":"w", "id":null, "revision":null,
        "name":" 页面 ", "html":"\n<script>/* private */</script>\r\n"
    })
}

#[test]
fn web_requires_strict_desktop_requests_bound_to_the_registration() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req);
    let page = ui(create()).unwrap();
    for req in [
        json!({"action":"webList","workspaceId":"w"}),
        json!({"action":"webRead","workspaceId":"w","id":page["id"]}),
        create(),
        json!({"action":"webDelete","workspaceId":"w","id":page["id"],"revision":page["revision"]}),
        json!({"action":"webRun","workspaceId":"w","html":"test"}),
    ] {
        assert_eq!(
            agent_request(&db, &path, "w", req.clone()).unwrap_err(),
            REQUEST
        );
        assert_eq!(
            developer_request(&db, &path, "w", req.clone()).unwrap_err(),
            REQUEST
        );
        let mut extra = req.clone();
        extra["other"] = json!(true);
        assert_eq!(ui(extra).unwrap_err(), REQUEST);
        let mut wrong = req;
        wrong["workspaceId"] = json!("old");
        assert_eq!(ui(wrong.clone()).unwrap_err(), WORKSPACE);
        wrong["workspaceId"] = json!(42);
        assert_eq!(ui(wrong.clone()).unwrap_err(), REQUEST);
        wrong.as_object_mut().unwrap().remove("workspaceId");
        assert_eq!(ui(wrong).unwrap_err(), REQUEST);
    }
    for key in ["id", "revision", "name", "html"] {
        let mut req = create();
        req.as_object_mut().unwrap().remove(key);
        assert_eq!(ui(req).unwrap_err(), REQUEST);
    }
    for (key, value) in [
        ("id", json!("fake")),
        ("revision", json!("fake")),
        ("name", json!("   ")),
        ("name", json!("🧪".repeat(61))),
        ("html", json!(false)),
    ] {
        let mut req = create();
        req[key] = value;
        assert_eq!(ui(req).unwrap_err(), REQUEST);
    }
    assert_eq!(ui(json!({"action":"list"})).unwrap(), json!([]));
    assert_eq!(
        agent_request(&db, &path, "w", json!({"action":"catalog"})).unwrap(),
        json!([])
    );
    let run = ui(json!({"action":"webRun","workspaceId":"w","html":"unsaved"})).unwrap();
    assert_eq!(run.as_object().unwrap().len(), 1);
    assert_eq!(run["token"].as_str().unwrap().len(), 32);
}

#[test]
fn web_round_trips_source_but_lists_only_metadata_and_rejects_stale_writes() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req);
    let list = json!({"action":"webList","workspaceId":"w"});
    assert_eq!(ui(list.clone()).unwrap(), json!([]));
    let page = ui(create()).unwrap();
    let id = &page["id"];
    let rev = &page["revision"];
    assert!(id.is_string() && rev.is_string());
    assert_eq!(page["html"], create()["html"]);
    assert_eq!(
        ui(list.clone()).unwrap(),
        json!([{"id":id,"name":"页面","revision":rev}])
    );
    let read = json!({"action":"webRead","workspaceId":"w","id":id});
    assert_eq!(ui(read.clone()).unwrap(), page);
    let mut save = create();
    save["id"] = id.clone();
    save["revision"] = rev.clone();
    save["html"] = json!("new");
    let updated = ui(save.clone()).unwrap();
    assert_ne!(&updated["revision"], rev);
    assert_eq!(updated["html"], "new");
    let mut delete = json!({"action":"webDelete","workspaceId":"w","id":id,"revision":rev});
    assert_eq!(ui(save.clone()).unwrap_err(), CONFLICT);
    assert_eq!(ui(delete.clone()).unwrap_err(), CONFLICT);
    assert_eq!(ui(read.clone()).unwrap(), updated);
    delete["revision"] = updated["revision"].clone();
    assert_eq!(ui(delete).unwrap(), Value::Null);
    assert_eq!(ui(read).unwrap_err(), MISSING);
    assert_eq!(ui(save).unwrap_err(), MISSING);
    assert_eq!(ui(list).unwrap(), json!([]));
}

#[test]
fn web_limits_utf8_bytes_and_pages_per_registration_and_cascades_removal() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req);
    let mut save = create();
    let html = "🧪".repeat(10 * 1024 * 1024 / 4);
    save["html"] = json!(format!("{html}x"));
    assert_eq!(ui(save.clone()).unwrap_err(), LIMIT);
    let run = json!({"action":"webRun","workspaceId":"w","html":save["html"]});
    assert_eq!(ui(run).unwrap_err(), LIMIT);
    save["html"] = json!(html);
    save["name"] = json!("🧪".repeat(60));
    let page = ui(save).unwrap();
    let read = json!({"action":"webRead","workspaceId":"w","id":page["id"]});
    assert_eq!(
        ui(read).unwrap()["html"].as_str().unwrap().len(),
        10_485_760
    );
    let run = json!({"action":"webRun","workspaceId":"w","html":page["html"]});
    assert_eq!(ui(run).unwrap()["token"].as_str().unwrap().len(), 32);
    for _ in 1..16 {
        ui(create()).unwrap();
    }
    assert_eq!(ui(create()).unwrap_err(), LIMIT);
    let mut update = create();
    update["id"] = page["id"].clone();
    update["revision"] = page["revision"].clone();
    ui(update).unwrap();
    db.0.lock()
        .execute("DELETE FROM workspaces WHERE id='w'", [])
        .unwrap();
    let remaining: i64 = db
        .read()
        .query_row("SELECT count(*) FROM plugin_studio_pages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(remaining, 0);
    db.0.lock()
        .execute(
            "INSERT INTO workspaces(id,path,name) VALUES('new',?1,'test')",
            [&path],
        )
        .unwrap();
    assert_eq!(ui(create()).unwrap_err(), WORKSPACE);
    assert_eq!(
        ui(json!({"action":"webList","workspaceId":"new"})).unwrap(),
        json!([])
    );
}
