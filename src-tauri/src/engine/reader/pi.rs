//! The task monitor lives as long as the RPC child, not the visible reply.
use super::{event_sink, EngineEvent, TurnCore, TurnState};
use crate::engine::pi_runtime::PiRuntime;
use serde_json::{json, Value};
use std::sync::Arc;

// Missing completion (e.g. a disabled callback) must not leak a child forever.
// The background task extension permits a 24-hour run. Leave time for delivery.
pub(super) const MAX_IDLE: std::time::Duration = std::time::Duration::from_secs(25 * 3600);

pub(super) struct PiSession {
    runtime: PiRuntime,
    sink: Arc<event_sink::EventSink>,
    pub(super) run_id: String,
    session_id: Option<String>,
    pub(super) seq: u64,
    visible: bool,
    pub(super) started: bool,
    pub(super) manual_compaction: bool,
    pub(super) expect_summary: bool,
}

impl Drop for PiSession {
    fn drop(&mut self) {
        // Also covers a forced reader abort. This is not another chat Done:
        // it invalidates live evidence, without overwriting observed outcomes.
        if self.visible {
            self.sink.push(json!({
                "runId": self.run_id, "sessionId": self.session_id, "engine": "pi",
                "seq": self.seq + 1, "kind": "pi_runtime", "data": { "closed": true },
                "ts": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64).unwrap_or(0)
            }));
            self.sink.flush();
        }
    }
}

impl TurnCore {
    pub(crate) fn observe_pi(&self, state: &mut TurnState, frame: &Value, handoff: bool) {
        if state.saw_done || state.saw_error {
            return;
        }
        let kind = frame["type"].as_str().unwrap_or_default();
        // Reopen before the first question, custom message or usage event;
        // a callback is not guaranteed to generate visible assistant text.
        if state.awaiting_followup && kind == "agent_start" {
            self.resume_followup(state);
        }
        let pi = state.pi.get_or_insert_with(|| {
            Box::new(PiSession {
                runtime: PiRuntime::default(),
                sink: Arc::clone(&self.sink),
                run_id: self.run_id.clone(),
                session_id: None,
                seq: 0,
                visible: false,
                started: false,
                manual_compaction: false,
                expect_summary: false,
            })
        });
        if pi.session_id != state.native_session_id {
            pi.session_id.clone_from(&state.native_session_id);
        }
        if kind == "agent_start" {
            // A completion summary is enqueued by pi-goal *inside*
            // agent_settled and delivered just after that frame.
            state.followup_deadline = None;
            pi.expect_summary = false;
            pi.started = true;
        } else if kind == "agent_settled" {
            pi.started = false;
        }
        if kind == "compaction_start" && frame["reason"] == "manual" && !pi.started {
            pi.manual_compaction = true;
        }
        if kind == "response" && frame["command"] == "compact" {
            pi.manual_compaction = false;
        }
        if kind == "tool_execution_end"
            && frame["toolName"] == "goal_complete"
            && frame["isError"] != true
        {
            pi.expect_summary = true;
        }
        if !matches!(
            kind,
            "extension_ui_request"
                | "tool_execution_start"
                | "tool_execution_end"
                | "message_end"
                | "response"
        ) {
            return;
        }
        let update = pi.runtime.observe(frame);
        let pending = pi.runtime.pending();
        pi.visible |= update.is_some();
        // Pi 1.10 replies "handled" for extension commands which never
        // invoke the model. There is no agent_settled in that case.
        let handled = kind == "response"
            && frame["command"] == "prompt"
            && frame["success"] == true
            && frame["data"]["disposition"] == "handled"
            && !pi.started
            && !state.awaiting_followup;
        if let Some(data) = update {
            state.push(&self.sink, &self.run_id, "pi", "pi_runtime", data);
        }
        if pending != state.pending_background_tasks {
            self.dispatch(state, EngineEvent::BackgroundTasks { pending }, handoff);
            if state.awaiting_followup {
                // A status-only callback can drain the last task with no new turn.
                let grace = if pending == 0 {
                    std::time::Duration::from_secs(2)
                } else {
                    MAX_IDLE
                };
                state.followup_deadline = Some(tokio::time::Instant::now() + grace);
            }
        }
        if handled {
            self.dispatch(state, EngineEvent::AgentSettled, handoff);
        }
    }
}
