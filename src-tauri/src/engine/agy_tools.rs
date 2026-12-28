//! Per-prompt ACP tool rows. The UI discards patches for unknown ids and
//! treats *any* result (even null) as settlement. Open once, patch arguments
//! by id, and hold output until an explicit terminal status.

use super::{
    parse_tool_args_value, qoder_session::tool_completed_result, tool_call_identity,
    tool_call_message_with_id, tool_call_patch_with_id, tool_path_arg, tool_result_patch_with_id,
    EngineEvent,
};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Tools {
    calls: HashMap<String, Call>,
}

#[derive(Default)]
enum Phase {
    #[default]
    Pending,
    Running,
    Done {
        missing_input: bool,
    },
}

#[derive(Default)]
struct Call {
    phase: Phase,
    name: Option<String>,
    input: Option<Value>,
    output: Option<Value>,
    content: Option<Value>,
}

impl Tools {
    pub(super) fn update(&mut self, update: &Value) -> Vec<EngineEvent> {
        let Some(id) = ["toolCallId", "toolCallID", "tool_call_id"]
            .iter()
            .find_map(|key| tool_call_identity(update.get(key)?.as_str()))
        else {
            return Vec::new();
        };
        let call = self.calls.entry(id.clone()).or_default();
        let status = update["status"].as_str();
        let terminal = matches!(status, Some("completed" | "failed"));
        let mut events = Vec::new();

        if let Phase::Done { missing_input } = &mut call.phase {
            // Completion can beat the original call. A late argument patch
            // fills the existing row without reopening or settling it again.
            if *missing_input {
                if let Some(input) = input_of(update) {
                    let name = call.name.as_deref().unwrap_or("tool");
                    events.push(tool_call_patch_with_id(name, Some(&input), Some(&id)));
                    *missing_input = false;
                }
            }
            return events;
        }

        // AGY can send in_progress -> pending -> in_progress for one id.
        // Backfill missing fields, but don't roll back newer values.
        let stale = matches!(call.phase, Phase::Running) && status == Some("pending");
        if status == Some("in_progress") {
            call.phase = Phase::Running;
        }
        let changed = merge_input(&mut call.input, input_of(update), stale);
        if !stale {
            // ACP updates replace supplied output fields; a later status-only
            // frame must not erase them. rawOutput is the machine-readable
            // result, content may additionally carry the failure diagnostic.
            if let Some(raw) = ["rawOutput", "output"]
                .iter()
                .find_map(|key| update.get(key).filter(|v| !v.is_null()))
            {
                call.output = Some(raw.clone());
            }
            if let Some(content) = update.get("content").filter(|v| !v.is_null()) {
                call.content = Some(content.clone());
            }
        }

        if let Some(name) = &call.name {
            if changed {
                events.push(tool_call_patch_with_id(
                    name,
                    call.input.as_ref(),
                    Some(&id),
                ));
            }
        } else {
            let name = name_of(update);
            // A status-only update can arrive before its named start. Wait
            // rather than permanently labelling the row "tool".
            if name.is_none() && !terminal && update["sessionUpdate"] == "tool_call_update" {
                return events;
            }
            let name = name.unwrap_or("tool");
            events.push(tool_call_message_with_id(
                name,
                call.input.as_ref(),
                Some(&id),
            ));
            call.name = Some(name.to_owned());
        }

        if terminal {
            let failed = status == Some("failed") || update["isError"] == true;
            let content = call.content.take().map(content_output);
            let error = failed
                .then(|| {
                    update["error"]
                        .as_str()
                        .or_else(|| update["error"]["message"].as_str())
                        .or_else(|| content.as_ref()?.as_str())
                })
                .flatten()
                .filter(|text| !text.trim().is_empty())
                .map(str::to_owned);
            let result = tool_completed_result(call.output.take().or(content), error, failed);
            events.push(tool_result_patch_with_id(
                call.name.as_deref().unwrap_or("tool"),
                Some(&result),
                Some(&id),
            ));
            // Retain just the per-turn identity for duplicate notifications.
            call.phase = Phase::Done {
                missing_input: call.input.take().is_none(),
            };
        }
        events
    }
}

fn name_of(update: &Value) -> Option<&str> {
    // A title may include the entire command. Prefer the tool's own name.
    ["name", "toolName", "tool_name", "canonical_name"]
        .iter()
        .filter_map(|key| update.get(key)?.as_str())
        .map(str::trim)
        .find(|name| !name.is_empty())
        .or_else(|| match update["kind"].as_str() {
            Some("execute") => Some("run_command"),
            Some(kind) if !kind.is_empty() && kind != "other" => Some(kind),
            _ => update["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        })
}

fn input_of(update: &Value) -> Option<Value> {
    let mut input = ["rawInput", "args", "input", "parameters"]
        .iter()
        .find_map(|key| parse_tool_args_value(update.get(key)?))?;
    // Keep AGY's original keys for inspection alongside the shared command
    // viewer / activity hints and file-chip keys.
    if tool_path_arg(&input).is_none() {
        if let Some(path) = [
            "TargetFile",
            "AbsolutePath",
            "FilePath",
            "DirectoryPath",
            "SearchPath",
        ]
        .iter()
        .find_map(|key| input.get(key)?.as_str().filter(|s| !s.trim().is_empty()))
        {
            input["path"] = Value::String(path.to_owned());
        }
    }
    if input.get("command").is_none() && input["CommandLine"].is_string() {
        input["command"] = input["CommandLine"].clone();
    }
    Some(input)
}

fn merge_input(current: &mut Option<Value>, incoming: Option<Value>, stale: bool) -> bool {
    let Some(next) = incoming else {
        return false;
    };
    if let (Some(Value::Object(fields)), Value::Object(additions)) = (&mut *current, &next) {
        let mut changed = false;
        for (key, value) in additions {
            if fields.get(key).is_none_or(|old| !stale && old != value) {
                fields.insert(key.clone(), value.clone());
                changed = true;
            }
        }
        return changed;
    }
    if current.as_ref().is_some_and(|old| stale || old == &next) {
        return false;
    }
    *current = Some(next);
    true
}

/// Unwrap ACP ToolCallContent for the existing text/image viewer. Don't
/// discard diffs, terminal handles or images when text is also present.
fn content_output(content: Value) -> Value {
    let Value::Array(mut blocks) = content else {
        return content;
    };
    for block in &mut blocks {
        if block["type"] == "content" && block["content"].is_object() {
            *block = block["content"].take();
        }
    }
    if !blocks.is_empty()
        && blocks
            .iter()
            .all(|b| b["type"] == "text" && b["text"].is_string())
    {
        return Value::String(blocks.iter().filter_map(|b| b["text"].as_str()).collect());
    }
    Value::Array(blocks)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn result<'a>(events: &'a [EngineEvent], id: &str, name: &str) -> &'a Value {
        match events {
            [EngineEvent::Message {
                text,
                tool_call_id: Some(key),
                result: Some(value),
                patch: true,
                ..
            }] if key == id && text == name => value,
            _ => panic!("expected one result for {id}: {events:?}"),
        }
    }

    #[test]
    fn permission_status_bounce_does_not_repeat_or_settle_the_call() {
        let mut tools = Tools::default();
        let command = json!({"CommandLine":"echo 测试","WaitMsBeforeAsync":100});
        let start = json!({
            "sessionUpdate":"tool_call", "toolCallId":"c", "status":"in_progress",
            "kind":"execute", "name":"run_command", "title":"echo 测试",
            "args":command, "rawInput":command
        });
        assert!(matches!(
            &tools.update(&start)[..],
            [EngineEvent::Message {
                text, role, tool_call_id: Some(id), args: Some(args),
                result: None, patch: false, ..
            }] if text == "run_command" && role == "tool" && id == "c"
                && args["command"] == "echo 测试" && args["CommandLine"] == args["command"]
                && args["WaitMsBeforeAsync"] == 100
        ));
        let waiting = json!({
            "sessionUpdate":"tool_call_update","toolCallId":"c","status":"pending",
            "args":{"CommandLine":"echo stale"}
        });
        assert!(tools.update(&waiting).is_empty());
        assert!(tools.update(&start).is_empty());
        let output = json!({"stdout":"测试\n","exitCode":0});
        let running = json!({
            "sessionUpdate":"tool_call_update","toolCallId":"c","rawOutput":output
        });
        assert!(tools.update(&running).is_empty());
        assert!(tools.update(&running).is_empty());
        let done = json!({
            "sessionUpdate":"tool_call_update","toolCallId":"c","status":"completed",
            "rawOutput":null
        });
        assert_eq!(result(&tools.update(&done), "c", "run_command"), &output);
        for replay in [done, waiting, running, start] {
            assert!(tools.update(&replay).is_empty());
        }
    }

    #[test]
    fn arguments_are_patched_before_terminal_receipt_and_siblings_use_ids() {
        let mut tools = Tools::default();
        for id in ["a", "b"] {
            let start = json!({
                "sessionUpdate":"tool_call","toolCallId":id,"name":"write_file",
                "status":"pending","rawInput":null,"args":{"TargetFile":id}
            });
            assert!(matches!(
                &tools.update(&start)[..],
                [EngineEvent::Message { path: Some(path), patch: false, result: None, .. }]
                    if path == id
            ));
        }
        let done = tools.update(&json!({
            "sessionUpdate":"tool_call_update","toolCallId":"b","status":"completed",
            "rawInput":{"FileContent":"行\n"},"rawOutput":false
        }));
        assert!(matches!(
            &done[0],
            EngineEvent::Message {
                tool_call_id: Some(id), args: Some(args), patch: true, result: None, ..
            } if id == "b" && args["path"] == "b" && args["FileContent"] == "行\n"
        ));
        assert_eq!(result(&done[1..], "b", "write_file"), &json!(false));
        let failed = tools.update(&json!({
            "sessionUpdate":"tool_call_update","toolCallId":"a","status":"failed",
            "rawOutput":{"isError":false,"details":{"path":"a"}},
            "content":[{"type":"content","content":{"type":"text","text":"denied"}}]
        }));
        assert_eq!(
            result(&failed, "a", "write_file"),
            &json!({"isError":true,"details":{"path":"a"},"text":"denied"})
        );
    }

    #[test]
    fn terminal_snapshot_preserves_input_and_non_text_output() {
        let mut tools = Tools::default();
        let diff = json!({"type":"diff","path":"x","oldText":"","newText":"t"});
        let frame = json!({
            "sessionUpdate":"tool_call","toolCallId":"r","title":"read_file",
            "status":"completed","rawInput":"{\"AbsolutePath\":\"x\"}",
            "content":[{"type":"content","content":{"type":"text","text":"ok"}},diff]
        });
        let events = tools.update(&frame);
        assert!(matches!(
            &events[0],
            EngineEvent::Message {
                path: Some(path), tool_call_id: Some(id), patch: false, ..
            } if path == "x" && id == "r"
        ));
        assert_eq!(
            result(&events[1..], "r", "read_file"),
            &json!([{"type":"text","text":"ok"},diff])
        );
        assert!(tools.update(&frame).is_empty());
    }

    #[test]
    fn update_before_start_waits_for_name_and_preserves_content() {
        let mut tools = Tools::default();
        let early = json!({
            "sessionUpdate":"tool_call_update","toolCallId":"r","status":"in_progress",
            "content":[{"type":"content","content":{"type":"text","text":"  一"}},
                       {"type":"content","content":{"type":"text","text":"🙂\n"}}]
        });
        assert!(tools.update(&early).is_empty());
        assert!(tools.update(&early).is_empty());
        let start = tools.update(&json!({
            "sessionUpdate":"tool_call","toolCallId":"r","status":"pending",
            "name":"read_file","input":{"path":"a.md"}
        }));
        assert!(matches!(
            &start[..],
            [EngineEvent::Message { patch:false, path:Some(path), .. }] if path == "a.md"
        ));
        let done = tools.update(&json!({
            "sessionUpdate":"tool_call_update","toolCallId":"r","status":"completed"
        }));
        assert_eq!(result(&done, "r", "read_file"), "  一🙂\n");
    }

    #[test]
    fn result_first_opens_a_row_and_late_input_only_fills_the_gap() {
        for (status, expected) in [
            ("completed", Value::Null),
            ("failed", json!({"isError":true})),
        ] {
            let mut tools = Tools::default();
            let finish = json!({
                "sessionUpdate":"tool_call_update","toolCallId":"x","status":status
            });
            let events = tools.update(&finish);
            assert!(matches!(
                &events[0],
                EngineEvent::Message { patch: false, tool_call_id: Some(id), .. } if id == "x"
            ));
            assert_eq!(result(&events[1..], "x", "tool"), &expected);
            let start = json!({
                "sessionUpdate":"tool_call","toolCallId":"x","name":"read_file",
                "rawInput":{"path":"late.md"}
            });
            assert!(matches!(
                &tools.update(&start)[..],
                [EngineEvent::Message {
                    patch:true, result:None, tool_call_id:Some(id), path:Some(path), ..
                }] if path == "late.md" && id == "x"
            ));
            assert!(tools.update(&start).is_empty());
            assert!(tools.update(&finish).is_empty());
        }
    }

    #[test]
    fn invalid_ids_cannot_patch_by_name() {
        let mut tools = Tools::default();
        for id in [Value::Null, json!(" "), json!(123)] {
            let update = json!({
                "sessionUpdate":"tool_call","name":"edit","toolCallId":id,
                "status":"failed","rawOutput":"rejected"
            });
            assert!(tools.update(&update).is_empty());
        }
        let events = tools.update(&json!({
            "sessionUpdate":"tool_call","name":"edit","toolCallId":"valid",
            "status":"failed","rawOutput":"rejected"
        }));
        assert_eq!(
            result(&events[1..], "valid", "edit"),
            &json!({"isError":true,"output":"rejected"})
        );
    }
}
