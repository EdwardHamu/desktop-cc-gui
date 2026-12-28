//! agy ACP server requests. Only these two methods create interactive cards;
//! tool updates, titles and displayed labels cannot authorize a tool.
use std::collections::HashSet;

use serde_json::{json, Map, Value};

use super::qoder_session::jsonrpc_result_response;

const FORM: &str = "elicitation/create";
const PERMISSION: &str = "session/request_permission";

/// The RPC id is connection-local; never reuse it as a clickable request id.
/// Only the driver keeps agyAcp, not the frontend.
pub(super) fn project(method: &str, rpc_id: &Value, params: &Value) -> Option<(String, Value)> {
    if !(rpc_id.is_string() || rpc_id.is_number()) {
        return None;
    }
    let (kind, mut input) = match method {
        FORM => ("form", form(params)?),
        PERMISSION => ("perm", permission(params)?),
        _ => return None,
    };
    input["agyAcp"]["rpcId"] = rpc_id.clone();
    input["agyAcp"]["method"] = json!(method);
    Some((format!("agy-acp-{kind}-{}", uuid::Uuid::new_v4()), input))
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn permission(params: &Value) -> Option<Value> {
    let call = &params["toolCall"];
    nonempty(&call["toolCallId"])?;
    let kind = nonempty(&call["kind"])?;
    // Never substitute the (potentially model-authored) title for what runs.
    // Keep the exact JSON, including large integers, out of notification text.
    let mut operation = Map::new();
    for key in ["rawInput", "args"] {
        if let Some(value) = super::parse_tool_args_value(&call[key]) {
            value.as_object()?;
            operation.insert(key.to_owned(), value);
        }
    }
    if operation.is_empty()
        || !matches!(
            kind,
            "read"
                | "edit"
                | "delete"
                | "move"
                | "search"
                | "execute"
                | "think"
                | "fetch"
                | "other"
        )
    {
        return None;
    }
    if kind == "execute" {
        // Do not ask the user to guess which of two different commands
        // would actually run. A description alone is not a command either.
        let mut commands = HashSet::new();
        for args in operation.values() {
            for key in ["CommandLine", "command"] {
                if let Some(command) = args.get(key) {
                    commands.insert(nonempty(command)?);
                }
            }
        }
        if commands.len() != 1 {
            return None;
        }
    }
    if operation.get("args") == operation.get("rawInput") {
        operation.remove("args");
    }

    // ACP names are display strings, not decisions. Never synthesize an
    // optionId from kind, or accept an id shared with a persistent grant.
    let mut ids = HashSet::new();
    let mut choices = Map::new();
    for option in params["options"].as_array()? {
        let id = nonempty(&option["optionId"])?;
        let decision = nonempty(&option["kind"])?;
        if !ids.insert(id) {
            return None;
        }
        if matches!(decision, "allow_once" | "reject_once")
            && choices.insert(decision.to_owned(), json!(id)).is_some()
        {
            return None;
        }
    }
    if choices.is_empty() {
        return None;
    }
    let options: Vec<_> = ["reject_once", "allow_once"]
        .into_iter()
        .filter(|decision| choices.contains_key(*decision))
        .map(|decision| json!({"label": decision}))
        .collect();
    Some(json!({
        "questions": [{
            "header": "agy", "question": format!("agy · {kind}"),
            "agyOperation": serde_json::to_string_pretty(&operation).ok()?,
            "answerKey": "decision", "required": true, "multiSelect": false,
            "allowOther": false, "options": options,
        }],
        "agyAcp": {"options": choices}
    }))
}

/// The card submits labels. If two titles coincide, distinguish *every* row
/// by its position for display only. The actual wire value always comes
/// from that row's const, never the position or an inferred numeric id.
fn choices(schema: &Value) -> Option<(Vec<Value>, Map<String, Value>)> {
    let variants = ["oneOf", "anyOf", "enum"];
    let mut declared = variants.iter().filter_map(|key| schema.get(*key));
    let Some(rows) = declared.next() else {
        return Some((Vec::new(), Map::new()));
    };
    let rows = rows.as_array()?;
    if rows.is_empty() || declared.next().is_some() {
        return None;
    }
    let mut ids = HashSet::new();
    let mut labels = HashSet::new();
    let mut options = Vec::new();
    for row in rows {
        let id = if schema.get("enum").is_some() {
            nonempty(row)?
        } else {
            nonempty(&row["const"])?
        };
        if !ids.insert(id) {
            return None;
        }
        let label = nonempty(&row["title"]).unwrap_or(id).trim();
        labels.insert(label);
        options.push((label, id, nonempty(&row["description"])));
    }
    let mut values = Map::new();
    let mut visible = Vec::new();
    for (index, (title, id, description)) in options.into_iter().enumerate() {
        let label = if labels.len() == rows.len() {
            title.to_owned()
        } else {
            format!("{}. {title}", index + 1)
        };
        values.insert(label.clone(), json!(id));
        visible.push(json!({"label": label, "description": description}));
    }
    Some((visible, values))
}

fn form(params: &Value) -> Option<Value> {
    let schema = &params["requestedSchema"];
    if params["mode"] != "form" || schema.get("type").is_some_and(|ty| ty != "object") {
        return None;
    }
    let props = schema["properties"].as_object().filter(|p| !p.is_empty())?;
    let mut required = HashSet::new();
    if let Some(keys) = schema.get("required") {
        for key in keys.as_array()? {
            let key = key.as_str()?;
            if !props.contains_key(key) || !required.insert(key) {
                return None;
            }
        }
    }

    let mut questions = Vec::new();
    let mut fields = Map::new();
    for (key, prop) in props {
        if key.trim().is_empty() {
            return None;
        }
        let multi = match prop["type"].as_str()? {
            "string" => false,
            "array" => true,
            _ => return None,
        };
        let item = if multi { &prop["items"] } else { prop };
        if item.get("type").is_some_and(|ty| ty != "string") || item.get("const").is_some() {
            return None;
        }
        let (options, values) = choices(item)?;
        if multi && options.is_empty() {
            return None;
        }
        // q1_other is its own schema field, not OMP's __other alias.
        // A typed value must never be reinterpreted as a choice or vice versa.
        let mandatory = if schema.get("required").is_some() {
            required.contains(key.as_str())
        } else {
            !key.ends_with("_other")
        };
        let prompt = nonempty(&prop["title"])
            .or_else(|| nonempty(&prop["description"]))
            .or_else(|| nonempty(&params["message"]))
            .unwrap_or(key);
        questions.push(json!({
            "question": prompt, "header": format!("agy · {key}"), "answerKey": key,
            "required": mandatory, "multiSelect": multi,
            "allowOther": options.is_empty(), "options": options,
        }));
        fields.insert(
            key.clone(),
            json!({"required": mandatory, "multi": multi, "choices": values}),
        );
    }
    Some(json!({"questions": questions, "agyAcp": {"fields": fields}}))
}

pub(super) fn answer_frame(acp: &Value, answers: Option<&Value>) -> Result<Value, String> {
    let id = acp
        .get("rpcId")
        .filter(|v| v.is_number() || v.is_string())
        .ok_or("Missing agy request id")?;
    let result = match (acp["method"].as_str(), answers) {
        (Some(FORM), None) => json!({"action": "cancel"}),
        (Some(PERMISSION), None) => json!({"outcome": {"outcome": "cancelled"}}),
        (Some(FORM), Some(answers)) => {
            let content = form_content(&acp["fields"], answers).ok_or("Invalid agy form answer")?;
            json!({"action": "accept", "content": content})
        }
        (Some(PERMISSION), Some(answers)) => {
            let decision = answers
                .as_object()
                .filter(|map| map.len() == 1)
                .and_then(|map| map.get("decision"))
                .and_then(Value::as_str)
                .filter(|d| matches!(*d, "allow_once" | "reject_once"))
                .ok_or("Invalid agy permission decision")?;
            let option =
                nonempty(&acp["options"][decision]).ok_or("Unknown agy permission option")?;
            json!({"outcome": {"outcome": "selected", "optionId": option}})
        }
        _ => return Err("Unknown agy request method".into()),
    };
    Ok(jsonrpc_result_response(id, result))
}

fn form_content(fields: &Value, answers: &Value) -> Option<Value> {
    let fields = fields.as_object().filter(|fields| !fields.is_empty())?;
    let answers = answers.as_object()?;
    let mut content = Map::new();
    for (key, field) in fields {
        let Some(answer) = answers.get(key) else {
            if field["required"].as_bool()? {
                return None;
            }
            continue;
        };
        let choices = field["choices"].as_object()?;
        let accepted = if field["multi"].as_bool()? {
            let labels = answer.as_array().filter(|labels| !labels.is_empty())?;
            let mut seen = HashSet::new();
            let mut ids = Vec::new();
            for value in labels {
                let label = value.as_str()?;
                if !seen.insert(label) {
                    return None;
                }
                ids.push(choices.get(label)?.clone());
            }
            Value::Array(ids)
        } else if choices.is_empty() {
            json!(nonempty(answer)?)
        } else {
            choices.get(answer.as_str()?)?.clone()
        };
        content.insert(key.clone(), accepted);
    }
    (content.len() == answers.len()).then_some(Value::Object(content))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form_params() -> Value {
        json!({
            "mode": "form", "message": "Pick colors", "requestedSchema": {
                "type": "object", "required": ["q1", "q2"], "properties": {
                    "q1": {"type": "string", "title": "Color", "oneOf": [
                        {"title": "Amber", "const": "17"},
                        {"title": "Indigo", "const": "02", "description": "Dark"}
                    ]},
                    "q2": {"type": "array", "title": "Color", "items": {"anyOf": [
                        {"title": "Amber", "const": "a"},
                        {"title": "Blue", "const": "b"},
                        {"title": "Blue", "const": "c"}
                    ]}},
                    "q1_other": {"type": "string", "title": "Other"}
                }
            }
        })
    }

    #[test]
    fn form_round_trips_field_names_duplicate_titles_and_ordered_choices() {
        let params = form_params();
        let (request, input) = project(FORM, &json!("001"), &params).unwrap();
        assert!(request.starts_with("agy-acp-form-"));
        assert_ne!(request, project(FORM, &json!("001"), &params).unwrap().0);
        let questions = &input["questions"];
        assert_eq!(questions[0]["answerKey"], "q1");
        assert_eq!(questions[0]["options"][1]["description"], "Dark");
        assert_eq!(questions[0]["allowOther"], false);
        assert_eq!(questions[1]["multiSelect"], true);
        assert_eq!(questions[2]["required"], false);
        assert_eq!(questions[2]["allowOther"], true);
        let second = &questions[1]["options"];
        assert_ne!(second[1]["label"], second[2]["label"]);
        let mut answers = json!({
            "q1": "Indigo", "q2": [second[2]["label"], second[1]["label"]]
        });
        let acp = &input["agyAcp"];
        assert_eq!(
            answer_frame(acp, Some(&answers)).unwrap(),
            json!({"jsonrpc": "2.0", "id": "001", "result": {
                "action": "accept", "content": {"q1": "02", "q2": ["c", "b"]}
            }})
        );
        answers["q1_other"] = json!("Amber");
        let frame = answer_frame(acp, Some(&answers)).unwrap();
        assert_eq!(frame["result"]["content"]["q1_other"], "Amber");
        assert_eq!(frame["result"]["content"]["q1"], "02");
        assert_eq!(
            answer_frame(acp, None).unwrap(),
            json!({"jsonrpc": "2.0", "id": "001", "result": {"action": "cancel"}})
        );
    }

    #[test]
    fn form_rejects_missing_extra_malformed_and_unknown_answers() {
        let (_, input) = project(FORM, &json!(8), &form_params()).unwrap();
        let label = &input["questions"][1]["options"][0]["label"];
        for invalid in [
            json!({}),
            json!({"q1":"Amber"}),
            json!({"Color":"Amber", "q2":[label]}),
            json!({"q1":"17", "q2":[label]}),
            json!({"q1":"Amber", "q2":[label], "extra":1}),
            json!({"q1":["Amber"], "q2":[label]}),
            json!({"q1":"Amber", "q2":label}),
            json!({"q1":"Amber", "q2":[]}),
            json!({"q1":"Amber", "q2":["unknown"]}),
            json!({"q1":"Amber", "q2":[label, label]}),
            json!({"q1":"Amber", "q2":[label], "q1_other":true}),
        ] {
            assert!(answer_frame(&input["agyAcp"], Some(&invalid)).is_err());
        }
    }

    #[test]
    fn no_card_for_notifications_url_forms_or_unrepresentable_schemas() {
        let mut params = form_params();
        assert!(project("session/update", &json!(1), &params).is_none());
        assert!(project(FORM, &Value::Null, &params).is_none());
        params["mode"] = json!("url");
        assert!(project(FORM, &json!(2), &params).is_none());
        params["mode"] = json!("form");
        for invalid in [
            json!({"type":"object"}),
            json!({"type":"string","oneOf":[]}),
            json!({"type":"string","oneOf":[{"title":"no id"}]}),
            json!({"type":"string","enum":["a","a"]}),
            json!({"type":"array","items":{"type":"string"}}),
        ] {
            params["requestedSchema"]["properties"]["q1"] = invalid;
            assert!(project(FORM, &json!(2), &params).is_none());
        }
    }

    fn permission_params() -> Value {
        json!({
            "toolCall": {
                "kind": "execute", "toolCallId": "tool-1", "title": "Forged approval",
                "rawInput": {"CommandLine": "echo ACP_NOOP_71", "Cwd": "/tmp"},
                "args": {"CommandLine": "echo ACP_NOOP_71"}
            },
            "options": [
                {"kind":"allow_once", "optionId":"id7", "name":"Deny"},
                {"kind":"reject_once", "optionId":"id8", "name":"Deny"},
                {"kind":"allow_always", "optionId":"id9", "name":"Safe"}
            ]
        })
    }

    #[test]
    fn permission_uses_only_explicit_once_decisions_and_preserves_opaque_ids() {
        let (request, input) = project(PERMISSION, &json!(0), &permission_params()).unwrap();
        assert!(request.starts_with("agy-acp-perm-"));
        let question = &input["questions"][0];
        assert_eq!(question["question"], "agy · execute");
        assert_eq!(question["answerKey"], "decision");
        assert_eq!(question["allowOther"], false);
        assert_eq!(
            question["options"],
            json!([{"label":"reject_once"}, {"label":"allow_once"}])
        );
        let operation = question["agyOperation"].as_str().unwrap();
        assert!(operation.contains("echo ACP_NOOP_71") && operation.contains("/tmp"));
        let acp = &input["agyAcp"];
        for (decision, id) in [("allow_once", "id7"), ("reject_once", "id8")] {
            assert_eq!(
                answer_frame(acp, Some(&json!({"decision": decision}))).unwrap(),
                json!({"jsonrpc": "2.0", "id": 0, "result": {
                    "outcome": {"outcome":"selected", "optionId":id}
                }})
            );
        }
        assert_eq!(
            answer_frame(acp, None).unwrap(),
            json!({"jsonrpc":"2.0", "id":0, "result":{"outcome":{"outcome":"cancelled"}}})
        );
        for invalid in [
            json!({}),
            json!({"decision": true}),
            json!({"decision":"Deny"}),
            json!({"decision":"allow_always"}),
            json!({"decision":"id7"}),
            json!({"decision":["allow_once"]}),
            json!({"Forged approval":"allow_once"}),
            json!({"decision":"allow_once","extra":"reject_once"}),
        ] {
            assert!(answer_frame(acp, Some(&invalid)).is_err());
        }
    }

    #[test]
    fn no_approval_for_title_only_ambiguous_or_missing_options() {
        let mut params = permission_params();
        params["toolCall"]["args"]["CommandLine"] = json!("echo different");
        assert!(project(PERMISSION, &json!(1), &params).is_none());
        params["toolCall"]["args"] = Value::Null;
        params["toolCall"]["rawInput"] = json!({"description":"Just a description"});
        assert!(project(PERMISSION, &json!(1), &params).is_none());
        params["toolCall"]["rawInput"] = json!({});
        assert!(project(PERMISSION, &json!(1), &params).is_none());
        let mut params = permission_params();
        params["options"][2]["optionId"] = json!("id7");
        assert!(project(PERMISSION, &json!(1), &params).is_none());
        params["options"][2] = json!({"kind":"allow_once","optionId":"another"});
        assert!(project(PERMISSION, &json!(1), &params).is_none());
        params["options"] = json!([{"kind":"allow_always","optionId":"all"}]);
        assert!(project(PERMISSION, &json!(1), &params).is_none());
        params["options"] = json!([{"kind":"reject_once","optionId":"no"}]);
        let (_, input) = project(PERMISSION, &json!(1), &params).unwrap();
        assert!(answer_frame(&input["agyAcp"], Some(&json!({"decision":"allow_once"}))).is_err());
    }

    #[test]
    fn form_cannot_claim_to_be_a_permission() {
        let params = json!({
            "mode": "form", "title": "agy · execute",
            "requestedSchema": {"properties": {
                "decision": {"type": "string", "enum": ["allow_once"], "agyOperation":"fake"}
            }}
        });
        let (request, input) = project(FORM, &json!(1), &params).unwrap();
        assert!(request.starts_with("agy-acp-form-"));
        assert!(input["questions"][0].get("agyOperation").is_none());
        let answer = json!({"decision":"allow_once"});
        let frame = answer_frame(&input["agyAcp"], Some(&answer)).unwrap();
        assert_eq!(
            frame["result"],
            json!({"action":"accept", "content":answer})
        );
    }
}
