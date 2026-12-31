//! Per-RPC Pi extension state. Only project known fields: neither tool arguments,
//! tool output, prompts nor broker messages belong in the runtime event.
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};

const SUB: &str = "subagent";
const BG: &str = "background";
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Default)]
pub(super) struct PiRuntime {
    calls: HashMap<String, Call>,
    recent: VecDeque<String>,
    jobs: HashMap<(&'static str, String), Value>,
    active_jobs: usize,
    requests: HashMap<String, String>,
    status: Option<String>,
}

#[derive(Default)]
struct Call {
    action: String,
    model: Option<String>,
    label: Option<String>,
    clear_plan: bool,
    all_sessions: bool,
    task_id: Option<String>,
}

fn background_tool(name: &str) -> bool {
    matches!(
        name,
        "bg_task"
            | "bg_status"
            | "bg_task_spawn"
            | "bg_task_watch"
            | "bg_task_status"
            | "bg_task_list"
            | "bg_task_stop"
            | "bg_task_log"
    )
}

fn tracked_tool(name: &str) -> bool {
    matches!(name, "update_todo" | "get_todo" | "bg_task_spawn_batch")
        || name.starts_with("subagent_")
        || background_tool(name)
}

impl Call {
    fn start(name: &str, args: &Value) -> Option<Self> {
        let mut call = Self::default();
        match name {
            "subagent_spawn" => {
                call.model = label(&args["model"]);
                call.label = args["label"].as_str().and_then(subagent_label);
            }
            "update_todo" => {
                call.clear_plan =
                    args["newTask"] == true || args["todo"].as_array().is_some_and(Vec::is_empty)
            }
            _ if background_tool(name) => {
                call.action = args["action"].as_str().unwrap_or_default().to_owned();
                call.task_id = args["id"]
                    .as_str()
                    .filter(|id| valid_id(id))
                    .map(str::to_owned);
                call.label = label(&args["name"]);
                call.all_sessions = args["all"] == true;
            }
            _ => return None,
        }
        Some(call)
    }
}

// pi-goal requests continuation at agent_end but dispatches only after
// agent_settled. A budgeted active goal shows a token balance instead.
fn goal_pending(status: &str) -> bool {
    matches!(status, "active" | "waiting")
        || status.starts_with("active ")
        || status.ends_with(" tok left")
}

fn label(value: &Value) -> Option<String> {
    let s = value.as_str()?.trim();
    (!s.is_empty() && !s.contains(char::is_control)).then(|| s.chars().take(128).collect())
}

// Ordinary display.label can be a task excerpt. Only a spawn argument or
// Inspect's separately constructed, privacy-filtered name is authoritative.
enum SubagentSource<'a> {
    Spawn(Call),
    Inspect(&'a Value),
    Wait,
    Other,
}

fn subagent_label(raw: &str) -> Option<String> {
    if raw.chars().take(81).count() > 80 || raw.contains(char::is_control) {
        return None;
    }
    let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    (!name.is_empty()).then_some(name)
}

fn label_suffix(display: &Value) -> Option<String> {
    let index = display["labelIndex"].as_u64()?;
    (2..=MAX_SAFE_INTEGER)
        .contains(&index)
        .then(|| format!(" ({index})"))
}

fn inspect_label(job: &Value, display: &Value) -> Option<String> {
    let name = display["label"].as_str()?;
    let suffix = label_suffix(display).unwrap_or_default();
    let base = name.strip_suffix(&suffix)?;
    if subagent_label(base).as_deref() != Some(base)
        || base
            .strip_prefix("Job #")
            .is_some_and(|n| n.parse::<u64>().is_ok())
    {
        return None;
    }
    for key in [
        "jobId",
        "task",
        "result",
        "error",
        "resultSummary",
        "errorSummary",
    ] {
        if let Some(text) = job[key].as_str() {
            if name == text || (text.encode_utf16().count() > 3 && name.contains(text)) {
                return None;
            }
        }
    }
    Some(name.to_owned())
}

fn valid_id(id: &str) -> bool {
    (1..=160).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.:".contains(&b))
}

fn state(raw: &str) -> Option<&'static str> {
    Some(match raw {
        "queued" | "starting" => "queued",
        "running" => "running",
        "waiting" => "waiting",
        "completed" | "succeeded" => "completed",
        "failed" | "timed_out" | "partial" => "failed",
        "cancelled" => "cancelled",
        "lost" => "unknown",
        _ => return None,
    })
}

fn active_state(state: &str) -> bool {
    matches!(state, "queued" | "running" | "waiting")
}

fn active(state: &Value) -> bool {
    state.as_str().is_some_and(active_state)
}

fn text(result: &Value) -> &str {
    let content = &result["content"];
    content
        .as_str()
        .or_else(|| content[0]["text"].as_str())
        .unwrap_or_default()
}

impl PiRuntime {
    pub(super) fn pending(&self) -> usize {
        // Even callback:false jobs need the same RPC session for status/stop.
        self.active_jobs + usize::from(self.status.as_deref().is_some_and(goal_pending))
    }

    pub(super) fn observe(&mut self, frame: &Value) -> Option<Value> {
        let mut delta = json!({});
        let mut jobs = Vec::new();
        match frame["type"].as_str()? {
            "response" if frame["command"] == "get_state" && frame["success"] == true => {
                // Never forward the full model: it can include provider headers.
                let model = &frame["data"]["model"];
                let provider = model["provider"].as_str()?;
                let id = model["id"].as_str()?;
                if provider.is_empty() || provider.contains('/') || id.is_empty() {
                    return None;
                }
                let window = model["contextWindow"].as_u64().filter(|w| *w > 0)?;
                delta["context"] = json!({
                    "model": format!("{provider}/{id}"), "window": window,
                    "autoCompactionEnabled": frame["data"]["autoCompactionEnabled"].as_bool(),
                });
            }
            "extension_ui_request"
                if frame["method"] == "setStatus" && frame["statusKey"] == "goal" =>
            {
                let status = match &frame["statusText"] {
                    Value::Null => None,
                    Value::String(s) if s.trim().is_empty() => None,
                    s => Some(label(s)?),
                };
                if status == self.status {
                    return None;
                }
                self.status = status;
                delta["status"] = json!(self.status);
            }
            "tool_execution_start" => {
                let name = frame["toolName"].as_str()?;
                let id = frame["toolCallId"].as_str()?;
                // Some providers reuse short IDs across turns.
                if tracked_tool(name) {
                    self.recent.retain(|seen| seen != id);
                    if let Some(call) = Call::start(name, &frame["args"]) {
                        self.calls.insert(id.to_owned(), call);
                    }
                }
            }
            "tool_execution_end" => self.tool(frame, &frame["result"], &mut jobs, &mut delta),
            "message_end" => {
                let msg = &frame["message"];
                match msg["role"].as_str()? {
                    "custom" => self.message(msg, &mut jobs),
                    "toolResult" => self.tool(msg, msg, &mut jobs, &mut delta),
                    _ => return None,
                }
            }
            _ => return None,
        }
        if !jobs.is_empty() {
            delta["jobs"] = Value::Array(jobs);
        }
        (!delta.as_object()?.is_empty()).then_some(delta)
    }

    fn tool(&mut self, frame: &Value, result: &Value, jobs: &mut Vec<Value>, delta: &mut Value) {
        let Some(name) = frame["toolName"].as_str() else {
            return;
        };
        if !tracked_tool(name) {
            return;
        }
        // Pi emits both tool_execution_end and message_end(toolResult). In
        // parallel batches the second copy can arrive after a newer snapshot.
        let call = if let Some(id) = frame["toolCallId"].as_str() {
            if self.recent.iter().any(|seen| seen == id) {
                return;
            }
            if self.recent.len() >= 256 {
                self.recent.pop_front();
            }
            self.recent.push_back(id.to_owned());
            self.calls.remove(id).unwrap_or_default()
        } else {
            Call::default()
        };
        let details = &result["details"];
        if frame["isError"] == true || result["isError"] == true || details["ok"] == false {
            return;
        }
        match name {
            "subagent_spawn" => self.subagent(details, SubagentSource::Spawn(call), jobs),
            "subagent_wait" => self.subagent(details, SubagentSource::Wait, jobs),
            "subagent_cancel" => self.subagent(details, SubagentSource::Other, jobs),
            "subagent_inspect" => {
                // Display rows and job summaries have independent ordering.
                // Ambiguous IDs must not attach another job's metadata.
                let mut displays = HashMap::new();
                if let Some(rows) = details["display"]["jobs"].as_array() {
                    for row in rows {
                        if let Some(id) = row["jobId"].as_str().filter(|id| valid_id(id)) {
                            displays
                                .entry(id)
                                .and_modify(|d| *d = &Value::Null)
                                .or_insert(row);
                        }
                    }
                }
                if let Some(items) = details["jobs"].as_array() {
                    for item in items {
                        let display = item["jobId"]
                            .as_str()
                            .and_then(|id| displays.get(id).copied())
                            .unwrap_or(&Value::Null);
                        self.subagent(item, SubagentSource::Inspect(display), jobs);
                    }
                }
            }
            "subagent_send" if details["accepted"] == true || details["duplicate"] == true => {
                if let Some(id) = details["requestId"]
                    .as_str()
                    .and_then(|r| self.requests.remove(r))
                {
                    self.upsert(SUB, &id, json!({"state":"running"}), jobs);
                }
            }
            "bg_task_spawn_batch" => {
                if let Some(launched) = details["launched"].as_array() {
                    for item in launched {
                        let Some(id) = item["id"].as_str() else {
                            continue;
                        };
                        let mut data = json!({"state":"running"});
                        if let Some(name) = label(&item["name"]) {
                            data["label"] = name.into();
                        }
                        self.upsert(BG, id, data, jobs);
                    }
                }
            }
            _ if background_tool(name) => {
                let action = name.strip_prefix("bg_task_").unwrap_or(&call.action);
                if call.all_sessions || details["status"] == "outcome_unknown" {
                    return;
                }
                if action == "list" {
                    for line in text(result).lines() {
                        let mut parts = line.split_whitespace();
                        if let (Some(id), Some(raw), Some("process" | "command_watch" | "watch")) =
                            (parts.next(), parts.next(), parts.next())
                        {
                            if let Some(state) = state(raw) {
                                self.upsert(BG, id, json!({"state":state}), jobs);
                            }
                        }
                    }
                } else if action == "log" {
                    // A log can settle a known task, never discover a new one.
                    let Some(id) = call.task_id else { return };
                    let Some(status) = log_terminal(text(result), &id) else {
                        return;
                    };
                    if self.jobs.contains_key(&(BG, id.clone())) {
                        self.upsert(BG, &id, json!({"state":status}), jobs);
                    }
                } else if matches!(action, "spawn" | "watch" | "status" | "stop" | "rebind") {
                    // Without a wrapper action the result could be arbitrary log output.
                    let Some((id, data)) = background(result, action, &call) else {
                        return;
                    };
                    if call.task_id.is_none_or(|requested| requested == id) {
                        self.upsert(BG, &id, data, jobs);
                    }
                }
            }
            "update_todo" | "get_todo" => harness(details, call.clear_plan, delta),
            _ => {}
        }
    }

    fn message(&mut self, msg: &Value, jobs: &mut Vec<Value>) {
        let d = &msg["details"];
        match msg["customType"].as_str() {
            Some("pi-subagents-completion") => self.subagent(d, SubagentSource::Other, jobs),
            Some("pi-subagents-message") => {
                let Some(id) = d["jobId"].as_str().filter(|id| valid_id(id)) else {
                    return;
                };
                if d["kind"] == "request" {
                    if let Some(req) = d["requestId"].as_str().filter(|r| valid_id(r)) {
                        self.requests.insert(req.to_string(), id.to_string());
                    }
                } else if d["kind"] != "response" {
                    return;
                }
                self.upsert(SUB, id, json!({"state":"running"}), jobs);
            }
            Some("background-completion-batch") => {
                // completionEventIds are outbox receipts, NOT task IDs.
                for line in text(msg).lines() {
                    if let Some((id, status)) = callback_row(line) {
                        self.upsert(BG, id, json!({"state":status}), jobs);
                    }
                }
            }
            // background-task-failure/stall are *running* incidents, not exits.
            _ => {}
        }
    }

    fn subagent(&mut self, details: &Value, source: SubagentSource<'_>, jobs: &mut Vec<Value>) {
        let Some(id) = details["jobId"].as_str().filter(|id| valid_id(id)) else {
            return;
        };
        // timedOut/interrupted describe the wait itself, not the child.
        let Some(status) = details["state"].as_str().and_then(|raw| match raw {
            "partial" => Some("partial"),
            "timed_out" => Some("timed_out"),
            _ => state(raw),
        }) else {
            return;
        };
        let mut data = json!({"state":status});
        let display = match &source {
            SubagentSource::Inspect(row) => *row,
            _ => &details["display"],
        };
        let millis = |key: &str| display[key].as_u64().filter(|n| *n <= MAX_SAFE_INTEGER);
        if let Some(elapsed) = millis("elapsedMs") {
            data["elapsedMs"] = elapsed.into();
        }
        match source {
            SubagentSource::Spawn(call) => {
                if let Some(model) = call.model {
                    data["model"] = model.into();
                }
                if let Some(mut name) = call.label {
                    if let Some(suffix) = label_suffix(display) {
                        if display["label"] == format!("{name}{suffix}") {
                            name.push_str(&suffix);
                        }
                    }
                    data["label"] = name.into();
                }
            }
            SubagentSource::Inspect(row) => {
                // Like Pi's Inspect view, require a valid elapsed snapshot for
                // the name. A later inspection cannot rename an existing job.
                if data["elapsedMs"].is_number()
                    && self
                        .jobs
                        .get(&(SUB, id.to_owned()))
                        .is_none_or(|j| j["label"].is_null())
                {
                    if let Some(name) = inspect_label(details, row) {
                        data["label"] = name.into();
                    }
                }
                if matches!(status, "failed" | "partial" | "timed_out") {
                    if let Some(reason) = row["reason"].as_str().filter(|r| {
                        matches!(
                            *r,
                            "Missing tool"
                                | "Unknown model"
                                | "Model unavailable"
                                | "Output limit"
                                | "Timed out"
                        )
                    }) {
                        data["reason"] = reason.into();
                    }
                }
            }
            SubagentSource::Wait => {
                if let Some(waited) = millis("waitedMs") {
                    data["waitedMs"] = waited.into();
                }
            }
            SubagentSource::Other => {}
        }
        copy_times(&mut data, details);
        self.upsert(SUB, id, data, jobs);
    }

    fn upsert(&mut self, kind: &'static str, id: &str, mut data: Value, jobs: &mut Vec<Value>) {
        if !valid_id(id) {
            return;
        }
        let job = self
            .jobs
            .entry((kind, id.to_owned()))
            .or_insert_with(|| json!({"kind":kind, "id":id}));
        let old = &job["state"];
        // A late launch, poll or broker message may enrich a finished job,
        // but must never resurrect it. An inspect snapshot only sees running
        // while the child is waiting for an answer.
        if !old.is_null() && (!active(old) || (old != "queued" && data["state"] == "queued")) {
            if kind == SUB && data["state"] != *old {
                // A late active snapshot can supply missing identity or start
                // time, never replace terminal timing or failure information.
                if let Some(fields) = data.as_object_mut() {
                    fields.retain(|key, _| {
                        matches!(key.as_str(), "label" | "model" | "startedAt")
                            && job[key].is_null()
                    });
                }
            }
            data["state"] = old.clone();
        }
        // pending() runs for every RPC frame, including every output token.
        // Adjust only on a real transition across the active/terminal boundary.
        match (active(old), active(&data["state"])) {
            (true, false) => self.active_jobs -= 1,
            (false, true) => self.active_jobs += 1,
            _ => {}
        }
        if kind == SUB {
            if !active(&data["state"]) {
                self.requests.retain(|_, target| target != id);
            } else if self.requests.values().any(|target| target == id) {
                data["state"] = "waiting".into();
            }
        }
        if let Some(fields) = data.as_object() {
            if fields.iter().all(|(key, value)| job[key] == *value) {
                return;
            }
            for (key, value) in fields {
                job[key] = value.clone();
            }
        }
        jobs.push(job.clone());
    }
}

// Only the envelope header is trusted. Never scan log lines for status,
// exit codes or timestamps, even if they look like another tool result.
fn log_terminal(body: &str, id: &str) -> Option<&'static str> {
    let mut lines = body.lines();
    let header = lines.next()?.strip_prefix(id)?.strip_prefix(' ')?;
    let raw = if let Some(log) = header.strip_prefix("log (") {
        let (status, suffix) = log.split_once(')')?;
        if !suffix.is_empty() {
            let (rows, unit) = suffix.strip_prefix(" · newest ")?.split_once(' ')?;
            if rows.parse::<usize>().ok()? == 0 || !matches!(unit, "display row" | "display rows") {
                return None;
            }
        }
        status
    } else if let Some(log) = header.strip_prefix("raw log (") {
        log.strip_suffix(')')?
    } else if lines.next()? == "stdout:" {
        // Durable logs start with "<id> <status>" followed by "stdout:".
        header
    } else {
        return None;
    };
    state(raw).filter(|s| !active_state(s))
}

fn callback_row(line: &str) -> Option<(&str, &'static str)> {
    let (id, rest) = line
        .strip_prefix("- source=background-task | id=")?
        .split_once(" | label=")?;
    // The label is JSON and can itself contain every separator in this row.
    let (label, tail) = rest.rsplit_once(" | status=")?;
    serde_json::from_str::<String>(label).ok()?;
    let (raw, inspect) = tail.split_once(" | inspect: bg_task_status id=")?;
    if inspect != id {
        return None;
    }
    Some((id, state(raw.split(';').next()?)?))
}

fn copy_times(data: &mut Value, details: &Value) {
    if let Some(t) = details["startedAt"].as_u64() {
        data["startedAt"] = t.into();
    }
    if !active(&data["state"]) {
        if let Some(t) = details["endedAt"]
            .as_u64()
            .or_else(|| details["finishedAt"].as_u64())
        {
            data["endedAt"] = t.into();
        }
    }
}

// Direct and supervised background tools put most lifecycle data in the
// identity line, NOT details. Never search arbitrary log tails for a state.
fn background(result: &Value, action: &str, call: &Call) -> Option<(String, Value)> {
    let body = text(result);
    let verbose = body
        .starts_with('{')
        .then(|| serde_json::from_str::<Value>(body).ok())
        .flatten();
    let details = verbose.as_ref().unwrap_or(&result["details"]);
    let mut lines = body.lines();
    let mut first = lines.next().unwrap_or_default();
    if first.starts_with("Cancellation request: ") {
        first = lines.next()?;
    } else if verbose.is_none()
        && !first.starts_with("Started ")
        && !first.starts_with("Background task ")
    {
        // Direct mode uses failureFirst: incident rows can precede the identity.
        // A supervised status already has its own leading identity, and must
        // not be overridden by arbitrary diagnostics further down.
        if !matches!(first.split_whitespace().nth(1), Some("process:" | "watch:")) {
            if let Some(identity) = lines
                .by_ref()
                .find(|s| s.starts_with("Background task ") || s.starts_with("Started background "))
            {
                first = identity;
            }
        }
    }
    let launch = matches!(action, "spawn" | "watch") || first.starts_with("Started ");
    let mut id = details["id"].as_str();
    let mut raw = details["status"].as_str();
    if let Some(line) = first.strip_prefix("Started background ") {
        let (_, label) = line.split_once(' ')?;
        let (label, status) = label.rsplit_once(". Status: ")?;
        let task = label
            .rsplit_once(" (")
            .map_or(label, |(_, s)| s.trim_end_matches(')'));
        id = id.or(Some(task));
        raw = Some(status.trim_end_matches('.'));
    } else if let Some(line) = first.strip_prefix("Started durable background ") {
        id = id.or(line.split_whitespace().nth(1));
        // Status follows the owner line. started=false can mean an existing execution.
        raw = lines
            .by_ref()
            .take(2)
            .find_map(|line| line.strip_prefix("Status: ")?.split(';').next())
            .or(raw);
    } else if let Some(line) = first.strip_prefix("Background task ") {
        let (task, status) = line.split_once(" is ")?;
        id = Some(task);
        raw = status
            .split_whitespace()
            .next()
            .map(|s| s.trim_end_matches('.'));
    } else {
        let mut words = first.split_whitespace();
        if let (Some(task), Some("process:" | "watch:"), Some(status)) =
            (words.next(), words.next(), words.next())
        {
            id = Some(task);
            raw = Some(status);
        }
    }
    let status = match raw {
        Some(s) => state(s)?,
        None if launch => "running",
        None => return None,
    };
    let mut data = json!({"state":status});
    if let Some(name) = call.label.clone().or_else(|| label(&details["name"])) {
        data["label"] = name.into();
    }
    copy_times(&mut data, details);
    let terminal = !active(&data["state"]);
    if terminal {
        if let Some(exit) = details["lastExitCode"]
            .as_i64()
            .or_else(|| details["exitCode"].as_i64())
        {
            data["exitCode"] = exit.into();
        }
    }
    for line in lines.take(8) {
        if let Some(times) = line.strip_prefix("started: ") {
            let mut times = times.split("; ended: ");
            for key in ["startedAt", "endedAt"] {
                if key == "endedAt" && !terminal {
                    break;
                }
                if let Some(time) = times
                    .next()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                {
                    data[key] = time.timestamp_millis().into();
                }
            }
        } else if terminal && line.starts_with("exit=") {
            if let Some(exit) = line[5..]
                .split_whitespace()
                .next()
                .and_then(|s| s.parse::<i64>().ok())
            {
                data["exitCode"] = exit.into();
            }
        }
    }
    Some((id?.to_owned(), data))
}

fn string_list(value: &Value) -> Option<Value> {
    let items = value.as_array()?;
    items.iter().all(Value::is_string).then(|| value.clone())
}

fn todo(item: &Value) -> Option<Value> {
    let step = item["step"].as_str()?.trim();
    let status = item["status"].as_str()?;
    if step.is_empty() || !matches!(status, "pending" | "in_progress" | "completed" | "blocked") {
        return None;
    }
    let mut row = json!({"step":step, "status":status});
    if let Some(id) = item["id"].as_str() {
        row["id"] = id.into();
    }
    if let Some(deps) = string_list(&item["dependsOn"]) {
        row["dependsOn"] = deps;
    }
    Some(row)
}

fn harness(details: &Value, clear_plan: bool, delta: &mut Value) {
    // Only committed task-context snapshots. Prompt reminders, detached
    // checklists and ledger entries are not the active checklist.
    if let Some(goal) = details.get("goal").or_else(|| details.get("outcome")) {
        if goal.is_null() {
            delta["goal"] = Value::Null;
        } else if let Some(objective) = goal["objective"].as_str().filter(|s| !s.trim().is_empty())
        {
            let mut data = json!({"objective":objective});
            if let Some(status) = goal["status"].as_str() {
                data["status"] = status.into();
            }
            if let Some(items) = string_list(&goal["doneWhen"]) {
                data["doneWhen"] = items;
            }
            delta["goal"] = data;
        }
    }
    if let Some(steps) = details["plan"]["steps"].as_array() {
        if let Some(rows) = steps.iter().map(todo).collect::<Option<Vec<_>>>() {
            delta["todos"] = Value::Array(rows);
        }
    } else if details["hasPlan"] == false
        || details.get("plan").is_some_and(Value::is_null)
        || (clear_plan && details["ok"] == true)
    {
        delta["todos"] = Value::Null;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str, details: Value, body: &str) -> Value {
        json!({"type":"tool_execution_end","toolName":name,
            "result":{"details":details,"content":[{"type":"text","text":body}]}})
    }

    fn custom(name: &str, details: Value, body: &str) -> Value {
        json!({"type":"message_end","message":{"role":"custom","customType":name,
            "details":details,"content":body}})
    }

    fn start(rt: &mut PiRuntime, name: &str, args: Value) {
        assert!(rt
            .observe(
                &json!({"type":"tool_execution_start","toolName":name,"toolCallId":"c","args":args})
            )
            .is_none());
    }

    #[test]
    fn child_wait_and_broker_are_not_completion_signals() {
        let mut rt = PiRuntime::default();
        start(
            &mut rt,
            "subagent_spawn",
            json!({"model":"m", "task":"secret"}),
        );
        let mut spawn = tool(
            "subagent_spawn",
            json!({"jobId":"j","state":"queued"}),
            "secret",
        );
        spawn["toolCallId"] = "c".into();
        assert_eq!(
            rt.observe(&spawn).unwrap(),
            json!({"jobs":[{"kind":SUB,"id":"j","state":"queued","model":"m"}]})
        );
        let wait = tool(
            "subagent_wait",
            json!({"jobId":"j","state":"running","timedOut":true}),
            "",
        );
        assert_eq!(rt.observe(&wait).unwrap()["jobs"][0]["state"], "running");
        let req = custom(
            "pi-subagents-message",
            json!({"jobId":"j","kind":"request","requestId":"r"}),
            "secret",
        );
        assert_eq!(rt.observe(&req).unwrap()["jobs"][0]["state"], "waiting");
        assert!(rt.observe(&wait).is_none());
        assert_eq!(rt.pending(), 1);
        let reply = tool(
            "subagent_send",
            json!({"requestId":"r","accepted":true}),
            "secret",
        );
        assert_eq!(rt.observe(&reply).unwrap()["jobs"][0]["state"], "running");
        let end = custom(
            "pi-subagents-completion",
            json!({"jobId":"j","state":"completed","result":"secret"}),
            "secret",
        );
        assert_eq!(
            rt.observe(&end).unwrap()["jobs"][0],
            json!({"kind":SUB,"id":"j","state":"completed","model":"m"})
        );
        assert!(rt.observe(&req).is_none());
        assert!(rt.observe(&end).is_none());
        assert_eq!(rt.pending(), 0);
    }

    #[test]
    fn named_child_uses_only_explicit_name_and_separate_wait_timing() {
        let mut rt = PiRuntime::default();
        start(
            &mut rt,
            "subagent_spawn",
            json!({"label":"检查 配置","task":"secret"}),
        );
        let mut spawn = tool(
            "subagent_spawn",
            json!({
                "jobId":"a", "state":"queued",
                "display":{"label":"检查 配置 (2)","labelIndex":2,"elapsedMs":0}
            }),
            "",
        );
        spawn["toolCallId"] = "c".into();
        assert_eq!(
            rt.observe(&spawn).unwrap()["jobs"][0]["label"],
            "检查 配置 (2)"
        );
        let wait = tool(
            "subagent_wait",
            json!({
                "jobId":"a","state":"running","timedOut":true,
                "display":{"label":"secret","elapsedMs":123,"waitedMs":45}
            }),
            "",
        );
        assert_eq!(
            rt.observe(&wait).unwrap()["jobs"][0],
            json!({
                "kind":SUB,"id":"a","state":"running","label":"检查 配置 (2)",
                "elapsedMs":123,"waitedMs":45
            })
        );
        let end = custom(
            "pi-subagents-completion",
            json!({
                "jobId":"a","state":"partial","result":"secret",
                "display":{"elapsedMs":234,"label":"secret"}
            }),
            "",
        );
        assert_eq!(
            rt.observe(&end).unwrap()["jobs"][0],
            json!({
                "kind":SUB,"id":"a","state":"partial","label":"检查 配置 (2)",
                "elapsedMs":234,"waitedMs":45
            })
        );
        assert!(rt.observe(&wait).is_none());
        assert_eq!(rt.pending(), 0);
    }

    #[test]
    fn inspect_joins_unique_snapshots_by_id_without_private_text() {
        let mut rt = PiRuntime::default();
        let frame = tool(
            "subagent_inspect",
            json!({
                "jobs":[
                    {"jobId":"a","state":"timed_out"},
                    {"jobId":"b","state":"partial","errorSummary":"secret"},
                    {"jobId":"c","state":"failed"},
                    {"jobId":"d","state":"running"}
                ],
                "display":{"jobs":[
                    {"jobId":"d","label":"unsafe","elapsedMs":-1},
                    {"jobId":"c","label":"wrong"},
                    {"jobId":"c","label":"ambiguous"},
                    {"jobId":"b","label":"contains secret","elapsedMs":9,"reason":"private error"},
                    {"jobId":"a","label":"检查","elapsedMs":88,"reason":"Timed out"}
                ]}
            }),
            "",
        );
        assert_eq!(
            rt.observe(&frame).unwrap()["jobs"],
            json!([
                {"kind":SUB,"id":"a","state":"timed_out","label":"检查","elapsedMs":88,"reason":"Timed out"},
                {"kind":SUB,"id":"b","state":"partial","elapsedMs":9},
                {"kind":SUB,"id":"c","state":"failed"},
                {"kind":SUB,"id":"d","state":"running"}
            ])
        );
        assert_eq!(rt.pending(), 1);
    }

    #[test]
    fn task_fallback_and_untrusted_duplicate_suffix_are_not_projected() {
        for (args, expected) in [
            (json!({"task":"secret"}), Value::Null),
            (json!({"label":"ok"}), json!("ok")),
        ] {
            let mut rt = PiRuntime::default();
            start(&mut rt, "subagent_spawn", args);
            let mut frame = tool(
                "subagent_spawn",
                json!({
                    "jobId":"a","state":"queued","display":{"label":"secret","labelIndex":2}
                }),
                "",
            );
            frame["toolCallId"] = "c".into();
            assert_eq!(rt.observe(&frame).unwrap()["jobs"][0]["label"], expected);
        }
    }

    #[test]
    fn terminal_child_wins_in_every_delivery_order() {
        for (raw, expected) in [
            ("cancelled", "cancelled"),
            ("partial", "partial"),
            ("timed_out", "timed_out"),
            ("failed", "failed"),
        ] {
            let events = [
                tool("subagent_spawn", json!({"jobId":"j","state":"queued"}), ""),
                tool(
                    "subagent_inspect",
                    json!({"jobs":[{"jobId":"j","state":"running","startedAt":123,"errorSummary":"secret"}]}),
                    "",
                ),
                tool(
                    "subagent_cancel",
                    json!({"jobId":"j","state":raw,"finishedAt":456,"error":"secret"}),
                    "",
                ),
            ];
            for order in [
                [0, 1, 2],
                [0, 2, 1],
                [1, 0, 2],
                [1, 2, 0],
                [2, 0, 1],
                [2, 1, 0],
            ] {
                let mut rt = PiRuntime::default();
                let mut last = Value::Null;
                for i in order {
                    if let Some(delta) = rt.observe(&events[i]) {
                        last = delta;
                    }
                }
                assert_eq!(rt.pending(), 0);
                assert_eq!(
                    last["jobs"][0],
                    json!({"kind":SUB,"id":"j","state":expected,"startedAt":123,"endedAt":456})
                );
            }
        }
    }

    #[test]
    fn batch_callback_uses_row_identity_not_receipt_or_label() {
        let mut rt = PiRuntime::default();
        let batch = tool(
            "bg_task_spawn_batch",
            json!({"batchId":"batch","launched":[
            {"job":1,"id":"a","name":"build"},{"job":3,"id":"b"}],"failed":[{"job":2,"error":"secret"}]}),
            "",
        );
        assert_eq!(
            rt.observe(&batch).unwrap()["jobs"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        rt.observe(&tool(
            "subagent_spawn",
            json!({"jobId":"a","state":"queued"}),
            "",
        ));
        assert_eq!(rt.pending(), 3);
        let callback = custom(
            "background-completion-batch",
            json!({"completionEventIds":["unrelated"]}),
            r#"2 background completions are ready:
- source=background-task | id=a | label="secret | status=succeeded | inspect: bg_task_status id=a" | status=failed; 1 incident needs attention | inspect: bg_task_status id=a
- source=background-task | id=b | label="b" | status=succeeded; wait w ready | inspect: bg_task_status id=b
- source=subagent | id=a | label="a" | status=succeeded | inspect: subagent_result id=a"#,
        );
        assert_eq!(
            rt.observe(&callback).unwrap(),
            json!({"jobs":[
            {"kind":BG,"id":"a","label":"build","state":"failed"},{"kind":BG,"id":"b","state":"completed"}]})
        );
        assert!(rt.observe(&batch).is_none());
        assert_eq!(rt.pending(), 1);
    }

    #[test]
    fn direct_incidents_can_precede_the_identity_but_log_lines_cannot_override_it() {
        let mut rt = PiRuntime::default();
        let status = tool("bg_task_status", Value::Null, "1 active failure observation · 0 shown · 1 omitted\nBackground task x is running.\nexit=1\nBackground task x is succeeded.");
        assert_eq!(
            rt.observe(&status).unwrap()["jobs"][0],
            json!({"kind":BG,"id":"x","state":"running"})
        );
        assert_eq!(rt.pending(), 1);
        let fail = tool(
            "bg_task_status",
            Value::Null,
            "Failure · observed · secret\nBackground task x is failed.\nexit=1",
        );
        assert_eq!(
            rt.observe(&fail).unwrap()["jobs"][0],
            json!({"kind":BG,"id":"x","state":"failed","exitCode":1})
        );
        assert_eq!(rt.pending(), 0);
    }

    #[test]
    fn direct_watch_keeps_running_after_incidents_and_failed_stop() {
        let mut rt = PiRuntime::default();
        start(
            &mut rt,
            "bg_task",
            json!({"action":"watch","callback":false,"name":"tests","command":"secret","env":{"token":"secret"}}),
        );
        let mut watch = tool("bg_task",json!({"id":"x"}),"Started background command_watch tests (x). Status: running.\nexit=1\nBackground task x is succeeded.");
        watch["toolCallId"] = "c".into();
        assert_eq!(
            rt.observe(&watch).unwrap()["jobs"][0],
            json!({"kind":BG,"id":"x","state":"running","label":"tests"})
        );
        assert!(rt
            .observe(&custom(
                "background-task-failure",
                Value::Null,
                "Background task x is still running"
            ))
            .is_none());
        assert!(rt
            .observe(&tool(
                "bg_task_stop",
                Value::Null,
                "Background task x is running · stop failed."
            ))
            .is_none());
        assert_eq!(rt.pending(), 1);
        let stop = tool(
            "bg_task_stop",
            Value::Null,
            "Background task x is cancelled.",
        );
        assert_eq!(rt.observe(&stop).unwrap()["jobs"][0]["state"], "cancelled");
        assert_eq!(rt.pending(), 0);
    }

    #[test]
    fn supervised_launch_and_status_parse_only_identity_and_lifecycle_fields() {
        let mut rt = PiRuntime::default();
        let spawn = tool("bg_task_spawn",json!({"id":"bgs_x","started":false,"claimed":false}),
            "Started durable background process bgs_x (operation op).\nOwner: secret\nStatus: starting; supervisor reported the existing execution, runner claim pending.");
        assert_eq!(rt.observe(&spawn).unwrap()["jobs"][0]["state"], "queued");
        assert_eq!(rt.pending(), 1);
        let status = tool("bg_task_status",Value::Null,"bgs_x process: failed (terminal)\noperation: op\nexit=7\nstarted: 2024-01-01T00:00:00.000Z; ended: 2024-01-01T00:00:00.034Z\nreason: secret");
        assert_eq!(
            rt.observe(&status).unwrap()["jobs"][0],
            json!({"kind":BG,"id":"bgs_x","state":"failed","exitCode":7,"startedAt":1704067200000_i64,"endedAt":1704067200034_i64})
        );
        assert_eq!(rt.pending(), 0);
        assert!(rt.observe(&spawn).is_none());
    }

    fn running_background() -> PiRuntime {
        let mut rt = PiRuntime::default();
        start(&mut rt, "bg_task_spawn", json!({"callback":false}));
        let mut spawn = tool(
            "bg_task_spawn",
            json!({"id":"x"}),
            "Started background process x. Status: running.",
        );
        spawn["toolCallId"] = "c".into();
        rt.observe(&spawn);
        assert_eq!(rt.pending(), 1);
        rt
    }

    fn finish(rt: &mut PiRuntime, name: &str, args: Value, body: &str) -> Option<Value> {
        start(rt, name, args);
        let mut end = tool(name, Value::Null, body);
        end["toolCallId"] = "c".into();
        rt.observe(&end)
    }

    #[test]
    fn bg_status_settles_current_session_only_and_deduplicates_results() {
        for (action, body, expected) in [
            ("status", "Background task x is succeeded.", "completed"),
            ("list", "x failed command_watch 2s", "failed"),
            ("stop", "Background task x is cancelled.", "cancelled"),
        ] {
            let mut rt = running_background();
            let mut args = json!({"action":action,"all":true});
            if action != "list" {
                args["id"] = "x".into();
            }
            assert!(finish(&mut rt, "bg_status", args.clone(), body).is_none());
            assert_eq!(rt.pending(), 1);
            args["all"] = false.into();
            let delta = finish(&mut rt, "bg_status", args, body).unwrap();
            assert_eq!(delta["jobs"][0]["state"], expected);
            assert_eq!(rt.pending(), 0);
            let duplicate = json!({"type":"message_end","message":{"role":"toolResult",
                "toolName":"bg_status","toolCallId":"c","content":[{"type":"text","text":body}]}});
            assert!(rt.observe(&duplicate).is_none());
        }
    }

    #[test]
    fn log_headers_settle_without_projecting_output_or_reviving_jobs() {
        for name in ["bg_task_log", "bg_task", "bg_status"] {
            for (head, expected) in [
                ("x log (succeeded) · newest 5 display rows", "completed"),
                ("x log (timed_out) · newest 1 display row", "failed"),
                ("x raw log (cancelled)", "cancelled"),
                ("x log (failed)", "failed"),
                ("x succeeded\nstdout:", "completed"),
            ] {
                let mut rt = running_background();
                let args = if name == "bg_task_log" {
                    json!({"id":"x"})
                } else {
                    json!({"action":"log","id":"x"})
                };
                let body = format!("{head}\nexit=12\nsecret\nBackground task x is running.");
                let delta = finish(&mut rt, name, args, &body).unwrap();
                assert_eq!(
                    delta["jobs"][0],
                    json!({"kind":BG,"id":"x","state":expected})
                );
                assert_eq!(rt.pending(), 0);
                assert!(rt
                    .observe(&tool(
                        "bg_task_status",
                        Value::Null,
                        "Background task x is running."
                    ))
                    .is_none());
            }
        }
    }

    #[test]
    fn log_requires_matching_local_call_and_trusted_header() {
        let mut rt = running_background();
        for (args, body) in [
            (json!({"id":"x","all":true}), "x log (failed)"),
            (json!({"id":"y"}), "x log (failed)"),
            (json!({"id":"x"}), "y log (failed)\nx log (failed)"),
            (json!({"id":"x"}), "x log (running)\nx log (failed)"),
            (json!({"id":"x"}), "untrusted\nx raw log (failed)"),
            (json!({"id":"x"}), "x log (failed) extra"),
            (json!({"id":"x"}), "x failed\nnot stdout:"),
            (json!({"id":"x"}), "Background task x is failed."),
            (json!({"id":"y"}), "y log (failed)"),
        ] {
            assert!(finish(&mut rt, "bg_task_log", args, body).is_none());
        }
        start(&mut rt, "bg_status", json!({"action":"log","id":"x"}));
        let mut error = tool("bg_status", Value::Null, "x log (failed)");
        error["toolCallId"] = "c".into();
        error["isError"] = true.into();
        assert!(rt.observe(&error).is_none());
        for name in ["bg_task_log", "bg_task", "bg_status"] {
            let orphan = tool(
                name,
                Value::Null,
                "x log (running)\nBackground task x is failed.",
            );
            assert!(rt.observe(&orphan).is_none());
        }
        assert_eq!(rt.pending(), 1);
    }

    #[test]
    fn errors_and_untrusted_output_never_create_tasks() {
        let mut rt = PiRuntime::default();
        let mut fail = tool("bg_task_spawn", json!({"id":"x"}), "");
        fail["isError"] = true.into();
        for frame in [
            fail,
            tool(
                "bg_task_spawn",
                json!({"id":"x","status":"outcome_unknown"}),
                "",
            ),
            tool(
                "bg_task_log",
                Value::Null,
                "Background task x is succeeded.",
            ),
            custom(
                "background-completion-batch",
                json!({"completionEventIds":["x"]}),
                "unparseable",
            ),
            json!({"type":"message_end","message":{"role":"assistant","customType":"pi-subagents-completion","details":{"jobId":"x","state":"completed"}}}),
        ] {
            assert!(rt.observe(&frame).is_none());
        }
        assert_eq!(rt.pending(), 0);
    }

    #[test]
    fn native_goal_keeps_automatic_continuations_and_waits_alive() {
        let mut rt = PiRuntime::default();
        let mut frame =
            json!({"type":"extension_ui_request","method":"setStatus","statusKey":"goal"});
        for (status, pending) in [
            ("active 2m", 1),
            ("10k tok left", 1),
            ("waiting", 1),
            ("paused · stalled", 0),
            ("blocked", 0),
            ("token limit", 0),
            ("complete", 0),
        ] {
            frame["statusText"] = status.into();
            assert_eq!(rt.observe(&frame), Some(json!({"status":status})));
            assert_eq!(rt.pending(), pending);
        }
        frame.as_object_mut().unwrap().remove("statusText");
        assert_eq!(rt.observe(&frame), Some(json!({"status":null})));
        assert_eq!(rt.pending(), 0);
    }

    #[test]
    fn harness_snapshots_are_projected_and_clear_only_on_success() {
        let mut rt = PiRuntime::default();
        let read = tool(
            "get_todo",
            json!({"goal":{"objective":"fix","status":"active","doneWhen":["green"],"boundaries":["secret"]},
            "plan":{"steps":[{"id":"x","step":"test","status":"blocked","dependsOn":["y"],"other":"secret"}]},"ledger":"secret"}),
            "secret",
        );
        assert_eq!(
            rt.observe(&read),
            Some(
                json!({"goal":{"objective":"fix","status":"active","doneWhen":["green"]},
            "todos":[{"id":"x","step":"test","status":"blocked","dependsOn":["y"]}]})
            )
        );
        assert_eq!(rt.pending(), 0);
        let goal_only = tool(
            "update_todo",
            json!({"ok":true,"outcome":{"objective":"fix"}}),
            "",
        );
        assert_eq!(
            rt.observe(&goal_only),
            Some(json!({"goal":{"objective":"fix"}}))
        );
        assert!(rt
            .observe(&tool(
                "update_todo",
                json!({"ok":false,"goal":null,"plan":null}),
                ""
            ))
            .is_none());
        start(&mut rt, "update_todo", json!({"todo":[]}));
        let mut clear = tool(
            "update_todo",
            json!({"ok":true,"goal":null}),
            "Todo cleared.",
        );
        clear["toolCallId"] = "c".into();
        assert_eq!(rt.observe(&clear), Some(json!({"goal":null,"todos":null})));
        assert!(rt.observe(&json!({"type":"message_end","message":{"role":"toolResult","toolName":"update_todo","toolCallId":"c","details":{"ok":true,"goal":null}}})).is_none());
    }
}
