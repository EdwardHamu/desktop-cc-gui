use super::*;

fn policy(mode: &str) -> Value {
    json!({"action":"policy","mode":mode,"enabled":true})
}
fn create(spec: Value) -> Value {
    json!({"action":"create","spec":spec,"summary":"Initial"})
}
fn submit(draft: &Value) -> Value {
    json!({"action":"publish","draftId":draft["draftId"]})
}
fn approve(p: &Value) -> Value {
    json!({"action":"approve","proposalId":p["proposalId"]})
}
fn safe() -> Value {
    let mut s = spec();
    s["tools"] = json!([]);
    s
}

#[test]
fn inventory_is_opt_in_minimal_fresh_and_bound_to_registration() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req).unwrap();
    let read = || studio_inventory(&db, &path, "w").unwrap();
    assert!(read().is_null());
    let mut doc = safe();
    doc["description"] = json!("not for inventory");
    let app = ui(apply(&doc, &Value::Null));
    ui(add(&app, "private"));
    assert!(read().is_null());
    ui(policy("manual"));
    assert_eq!(
        studio_inventory(&db, &path, "another").unwrap_err(),
        WORKSPACE
    );
    assert_eq!(
        read(),
        json!([{"id":"tasks","name":"Tasks","view":"board","enabled":true}])
    );
    doc["name"] = json!("任务🧪");
    let updated = ui(apply(&doc, &app["revision"]));
    let off = ui(action("disable", &updated));
    assert_eq!(
        read(),
        json!([{"id":"tasks","name":"任务🧪","view":"board","enabled":false}])
    );
    ui(json!({"action":"policy","enabled":false,"mode":"manual"}));
    assert!(read().is_null());
    ui(policy("auto"));
    ui(action("uninstall", &off));
    assert_eq!(read(), json!([]));
}

fn forced(mode: &str) -> Value {
    let mut request = policy(mode);
    request["forceVerification"] = json!(true);
    request
}

#[test]
fn default_release_defers_to_pi_and_rejects_stale_verification() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req).unwrap();
    let pi = |req| developer_request(&db, &path, "w", req);
    let state = || ui(json!({"action":"development"}));
    assert_eq!(state()["forceVerification"], false);
    ui(policy("auto"));
    db.0.lock()
        .execute(
            "UPDATE studio_development SET state=json_remove(state,'$.forceVerification')",
            [],
        )
        .unwrap();
    assert_eq!(state()["forceVerification"], false);
    assert_eq!(pi(forced("auto")).unwrap_err(), REQUEST);
    let app = pi(submit(&pi(create(safe())).unwrap())).unwrap();
    assert_eq!(app["status"], "applied");
    assert_eq!(app["verified"], false);
    assert!(app.get("checks").is_none());
    assert_eq!(app["next"], action("verify", &app));
    ui(add(&app, "private"));
    let verified = pi(app["next"].clone()).unwrap();
    assert_eq!(verified["status"], "verified");
    assert_eq!(verified["revision"], app["revision"]);
    assert_eq!(verified["spec"], safe());
    assert_eq!(verified["preview"].as_array().unwrap().len(), 3);
    assert!(verified["checks"]
        .to_string()
        .contains("installed_revision"));
    assert!(!verified.to_string().contains("private"));
    let mut next = safe();
    next["view"] = json!("cards");
    let update = ui(apply(&next, &app["revision"]));
    assert_eq!(update["verified"], false);
    assert_eq!(pi(app["next"].clone()).unwrap_err(), CONFLICT);
    let current = pi(action_without_rev("verify")).unwrap();
    assert_eq!(current["revision"], update["revision"]);
    assert!(!current["checks"].to_string().contains("installed_revision"));
    let rolled = pi(action("rollback", &update)).unwrap();
    assert_eq!(rolled["verified"], false);
    assert_eq!(pi(rolled["next"].clone()).unwrap()["spec"], safe());
    let apps = ui(json!({"action":"list"}));
    assert_eq!(apps[0]["rows"].as_array().unwrap().len(), 1);
}

#[test]
fn switching_verification_revokes_pending_but_keeps_drafts_and_legacy_policy() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req).unwrap();
    let pi = |req| developer_request(&db, &path, "w", req).unwrap();
    ui(policy("manual"));
    let draft = pi(create(safe()));
    let pending = pi(submit(&draft));
    assert!(pending.get("next").is_none());
    ui(forced("manual"));
    assert_eq!(ui(policy("manual"))["forceVerification"], true);
    assert_eq!(
        desktop_request(&db, &path, approve(&pending)).unwrap_err(),
        MISSING
    );
    let mut off = policy("manual");
    off["forceVerification"] = json!(false);
    ui(off);
    let result = ui(approve(&pi(submit(&draft))));
    assert_eq!(result["verified"], false);
    assert_eq!(pi(result["next"].clone())["revision"], result["revision"]);
}

fn accepted(result: &Value) {
    assert_eq!(result["verified"], true);
    assert!(result.get("next").is_none());
    assert_eq!(
        result["checks"],
        json!([
            "schema",
            "installed_spec",
            "installed_revision",
            "enabled_state",
            "version_history",
            "sample_add",
            "sample_list"
        ])
    );
}

#[test]
fn failed_acceptance_rolls_back_app_history_and_proposal_consumption() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req);
    let pi = |req| developer_request(&db, &path, "w", req).unwrap();
    ui(forced("manual")).unwrap();
    let installed = ui(apply(&safe(), &Value::Null)).unwrap();
    accepted(&installed);
    ui(add(&installed, "retain")).unwrap();
    ui(policy("manual")).unwrap();
    let draft = pi(json!({"action":"update","revision":installed["revision"],"spec":spec()}));
    let pending = pi(submit(&draft));
    assert!(pending.get("verified").is_none());
    let snapshot = || {
        [
            ui(json!({"action":"list"})).unwrap(),
            ui(action_without_rev("history")).unwrap(),
            ui(json!({"action":"development"})).unwrap(),
        ]
    };
    let before = snapshot();
    for mutation in [
        "UPDATE plugin_studio_apps SET definition=json_set(definition,'$.revision','wrong')",
        "UPDATE plugin_studio_apps SET rows_json='[]'",
        "DELETE FROM studio_versions",
    ] {
        db.0.lock()
            .execute_batch(&format!(
                "CREATE TEMP TRIGGER fault AFTER UPDATE ON plugin_studio_apps
                 WHEN NEW.definition <> OLD.definition AND NEW.definition NOT LIKE '%wrong%'
                 BEGIN {mutation}; END;"
            ))
            .unwrap();
        assert_eq!(
            ui(approve(&pending)).unwrap_err(),
            "studio_verification_failed"
        );
        assert_eq!(snapshot(), before);
        db.0.lock().execute_batch("DROP TRIGGER fault").unwrap();
    }
    let result = ui(approve(&pending)).unwrap();
    accepted(&result);
    assert!(result.get("rows").is_none());
    accepted(&ui(action("rollback", &result)).unwrap());
}

#[test]
fn desktop_only_policy_and_isolated_development_survive_restart() {
    let (scratch, db, path) = fixture();
    let pi = |req| developer_request(&db, &path, "w", req);
    let ui = |req| desktop_request(&db, &path, req);
    assert_eq!(pi(create(spec())).unwrap_err(), FORBIDDEN);
    assert_eq!(pi(policy("auto")).unwrap_err(), REQUEST);
    assert_eq!(
        ui(json!({"action":"development"})).unwrap()["enabled"],
        false
    );
    ui(forced("manual")).unwrap();
    assert_eq!(
        developer_request(&db, &path, "wrong", create(spec())).unwrap_err(),
        WORKSPACE
    );
    let mut bad = spec();
    bad["script"] = json!("no");
    assert_eq!(pi(create(bad)).unwrap_err(), SPEC);
    let draft = pi(create(spec())).unwrap();
    assert_eq!(draft["preview"].as_array().unwrap().len(), 3);
    assert_eq!(pi(create(spec())).unwrap_err(), CONFLICT);
    for action in ["validate", "preview", "diff", "test"] {
        let checked = pi(json!({"action":action,"draftId":draft["draftId"]})).unwrap();
        assert_eq!(checked["checks"].as_array().unwrap().len(), 4);
    }
    let p = pi(submit(&draft)).unwrap();
    assert_eq!(pi(submit(&draft)).unwrap(), p);
    assert_eq!(p["status"], "pending");
    assert_eq!(pi(approve(&p)).unwrap_err(), REQUEST);
    assert_eq!(ui(json!({"action":"list"})).unwrap(), json!([]));
    drop(db);
    let db = Db::open_at(&scratch.path("app.db")).unwrap();
    let ui = |req| desktop_request(&db, &path, req);
    let state = ui(json!({"action":"development"})).unwrap();
    assert_eq!(state["pending"][0]["proposalId"], p["proposalId"]);
    assert_eq!(state["drafts"][0]["draftId"], draft["draftId"]);
    let result = ui(approve(&p)).unwrap();
    assert_eq!(result["status"], "applied");
    accepted(&result);
    assert_eq!(ui(approve(&p)).unwrap_err(), MISSING);
    let apps = ui(json!({"action":"list"})).unwrap();
    assert_eq!(apps[0]["rows"], json!([]));
    assert_eq!(apps[0]["revision"], result["revision"]);
    assert_eq!(
        ui(json!({"action":"development"})).unwrap()["drafts"],
        json!([])
    );
}

#[test]
fn stale_proposals_cannot_be_approved_after_replacement_denial_or_revocation() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req);
    let pi = |req| developer_request(&db, &path, "w", req);
    ui(policy("manual")).unwrap();
    let first = pi(create(spec())).unwrap();
    let p = pi(submit(&first)).unwrap();
    let mut req = create(safe());
    req["draftId"] = first["draftId"].clone();
    let draft = pi(req).unwrap();
    assert_eq!(ui(approve(&p)).unwrap_err(), MISSING);
    assert_eq!(pi(submit(&first)).unwrap_err(), MISSING);
    let p = pi(submit(&draft)).unwrap();
    ui(json!({"action":"reject","proposalId":p["proposalId"]})).unwrap();
    assert_eq!(ui(approve(&p)).unwrap_err(), MISSING);
    let p = pi(submit(&draft)).unwrap();
    ui(json!({"action":"policy","enabled":false,"mode":"manual"})).unwrap();
    assert_eq!(pi(submit(&draft)).unwrap_err(), FORBIDDEN);
    ui(policy("manual")).unwrap();
    assert_eq!(ui(approve(&p)).unwrap_err(), MISSING);
    let p = pi(submit(&draft)).unwrap();
    ui(json!({"action":"discard","draftId":draft["draftId"]})).unwrap();
    assert_eq!(ui(approve(&p)).unwrap_err(), MISSING);
    assert_eq!(ui(json!({"action":"list"})).unwrap(), json!([]));
}

#[test]
fn auto_mode_never_grants_new_tools_or_deletes_data_and_history_is_scoped() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req).unwrap();
    let pi = |req| developer_request(&db, &path, "w", req).unwrap();
    ui(forced("auto"));
    let app = pi(submit(&pi(create(safe()))));
    assert_eq!(app["status"], "applied");
    accepted(&app);
    ui(add(&app, "private-row-secret"));
    let draft = pi(json!({"action":"update","revision":app["revision"],"spec":spec()}));
    let pending = pi(submit(&draft));
    assert_eq!(pending["status"], "pending");
    let app = ui(approve(&pending));
    let catalog = || json!({"action":"catalog"});
    for res in [
        pi(catalog()),
        pi(action_without_rev("inspect")),
        pi(action_without_rev("verify")),
        pi(action_without_rev("logs")),
        pi(action_without_rev("history")),
        app.clone(),
    ] {
        assert!(!res.to_string().contains("private-row-secret"));
    }
    assert_eq!(
        agent_request(&db, &path, "w", action("list", &app)).unwrap()[0]["values"]["title"],
        "private-row-secret"
    );
    let back = pi(action("rollback", &app));
    assert_eq!(back["status"], "applied");
    accepted(&back);
    assert_eq!(back["spec"]["tools"], json!([]));
    let forward = pi(action("rollback", &back));
    assert_eq!(forward["status"], "pending");
    let versions = ui(action_without_rev("history"));
    assert_eq!(versions.as_array().unwrap().len(), 3);
    let restored = ui(
        json!({"action":"restore","id":"tasks","revision":back["revision"],"versionId":versions[1]["versionId"]}),
    );
    assert_eq!(restored["spec"], spec());
    accepted(&restored);
    assert_eq!(restored["rows"].as_array().unwrap().len(), 1);
    assert_eq!(
        desktop_request(&db, &path, approve(&forward)).unwrap_err(),
        MISSING
    );
    let off = pi(action("disable", &restored));
    assert_eq!(off["enabled"], false);
    let on = pi(action("enable", &off));
    assert_eq!(on["status"], "pending");
    let on = ui(approve(&on));
    let uninstall = pi(action("uninstall", &on));
    assert_eq!(uninstall["status"], "pending");
    ui(approve(&uninstall));
    assert_eq!(ui(action_without_rev("list")), json!([]));
    assert_eq!(pi(catalog())["apps"], json!([]));
    let recreated = pi(submit(&pi(create(safe()))));
    assert_eq!(recreated["status"], "applied");
    assert_eq!(
        ui(action_without_rev("history")).as_array().unwrap().len(),
        1
    );
}

fn action_without_rev(action: &str) -> Value {
    if action == "list" {
        json!({"action":"list"})
    } else {
        json!({"action":action,"id":"tasks"})
    }
}

#[test]
fn smart_requires_initial_review_and_rechecks_compatibility_and_revision() {
    let (_scratch, db, path) = fixture();
    let ui = |req| desktop_request(&db, &path, req).unwrap();
    let pi = |req| developer_request(&db, &path, "w", req);
    ui(policy("smart"));
    let pending = pi(submit(&pi(create(safe())).unwrap())).unwrap();
    assert_eq!(pending["status"], "pending");
    let app = ui(approve(&pending));
    let update = |spec: Value| json!({"action":"update","revision":app["revision"],"spec":spec});
    let mut next = safe();
    next["fields"][0]["key"] = json!("changed");
    assert_eq!(pi(update(next)).unwrap_err(), INCOMPATIBLE);
    let mut next = safe();
    next["view"] = json!("cards");
    let draft = pi(update(next)).unwrap();
    let result = pi(submit(&draft)).unwrap();
    assert_eq!(result["status"], "applied");
    assert_eq!(pi(update(safe())).unwrap_err(), CONFLICT);
    assert_eq!(
        pi(action("rollback", &result)).unwrap()["status"],
        "pending"
    );
    let state = ui(json!({"action":"development"}));
    let p = &state["pending"][0];
    ui(action("disable", &result));
    assert_eq!(
        desktop_request(&db, &path, approve(p)).unwrap_err(),
        MISSING
    );
    db.0.lock()
        .execute("DELETE FROM workspaces WHERE id='w'", [])
        .unwrap();
    for table in [
        "studio_development",
        "studio_versions",
        "plugin_studio_apps",
    ] {
        let count: i64 = db
            .read()
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }
}
