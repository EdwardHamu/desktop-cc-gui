//! Local Antigravity transport. Each run owns one stdio connection. Reuse the
//! native conversation (not a process with stale permissions) via session/load.
//! Only the prompt router may publish messages or interactive requests.
use super::qoder_session::{
    encode_ndjson, jsonrpc_error_response, jsonrpc_notification, jsonrpc_result_response,
    spawn_piped_acp, AcpLine, AcpProcess, RPC_HANDSHAKE_TIMEOUT, SESSION_NEW_TIMEOUT,
    SESSION_RESUME_TIMEOUT,
};
use super::{
    agy_questions, agy_snapshot, agy_tools::Tools, images, BuiltCommand, ChildEntry, EngineEvent,
    SendRequest, TurnCore, TurnState, VirtualRunGuard,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::time::timeout;

const FORM: &str = "elicitation/create";
const PERMISSION: &str = "session/request_permission";

/// Serialize against cancellation and a second click on the same card. Use the
/// actual entry, never look stdin up by a potentially rebound session alias.
pub(super) async fn answer(
    entry: &ChildEntry,
    request_id: &str,
    context: &Value,
    answers: Option<&Value>,
) -> Result<(), String> {
    let response = encode_ndjson(&agy_questions::answer_frame(context, answers)?)?;
    let pipe = entry.stdin.as_ref().ok_or("AGY connection closed")?;
    let mut writer = pipe.lock().await;
    let stdin = writer.as_mut().ok_or("AGY connection closed")?;
    {
        let mut pending = entry
            .questions
            .lock()
            .map_err(|_| "AGY question state unavailable")?;
        if entry.killed.load(Ordering::SeqCst)
            || pending.get(request_id).and_then(|v| v.get("agyAcp")) != Some(context)
        {
            return Err("AGY question is no longer pending".into());
        }
        // Never retry a partially written approval. Close a broken pipe so
        // that the reader settles the run instead of awaiting another answer.
        pending.remove(request_id);
    }
    if !matches!(
        timeout(Duration::from_secs(3), stdin.write_all(&response)).await,
        Ok(Ok(()))
    ) {
        *writer = None;
        return Err("AGY answer write failed; connection closed".into());
    }
    Ok(())
}

fn decline(id: &Value, method: &str) -> Value {
    match method {
        FORM => jsonrpc_result_response(id, json!({"action":"cancel"})),
        PERMISSION => jsonrpc_result_response(id, json!({"outcome":{"outcome":"cancelled"}})),
        _ => jsonrpc_error_response(id, -32601, "Unsupported AGY client request"),
    }
}

fn requested_selection<'a>(
    req: &'a SendRequest,
    config: &Value,
) -> (Option<&'a str>, Option<&'a str>) {
    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty() && *m != "default");
    let effort = req
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty() && *e != "auto");
    // agy models lists e.g. gemini-helium-xhigh, while ACP advertises
    // gemini-helium + thought_level. Never split a literal advertised slug.
    if let Some(slug) = model {
        if !offers(config, "model", slug) {
            if let Some((base, level)) = slug.rsplit_once('-') {
                if matches!(level, "low" | "medium" | "high" | "xhigh" | "max" | "none")
                    && offers(config, "model", base)
                {
                    return (Some(base), Some(level));
                }
            }
        }
    }
    (model, effort)
}

fn option<'a>(config: &'a Value, id: &str) -> Option<&'a Value> {
    config["configOptions"]
        .as_array()?
        .iter()
        .find(|v| v["id"] == id)
}

fn offers(config: &Value, id: &str, value: &str) -> bool {
    option(config, id)
        .and_then(|v| v["options"].as_array())
        .is_some_and(|options| options.iter().any(|item| item["value"] == value))
}

fn current<'a>(config: &'a Value, id: &str) -> Option<&'a str> {
    option(config, id)?["currentValue"].as_str()
}

/// session/load reverts to CLI defaults. Reassert the selection *before* each
/// prompt; changing model can replace the available thought levels.
async fn configure(
    acp: &mut AcpProcess,
    session: &str,
    req: &SendRequest,
    mut config: Value,
    killed: &AtomicBool,
    context: &mut Option<(u64, u64)>,
) -> Result<Option<String>, String> {
    let (model, effort) = requested_selection(req, &config);
    let mode = match req.permission.as_deref() {
        Some("plan") => "plan",
        Some("manual" | "bypass") => "default",
        _ => "accept-edits",
    };
    for (key, value) in [
        ("model", model),
        ("thought_level", effort),
        ("mode", Some(mode)),
    ] {
        let Some(value) = value else { continue };
        if current(&config, key) == Some(value) {
            continue;
        }
        if !offers(&config, key, value) {
            return Err(format!("AGY does not offer the requested {key}: {value}"));
        }
        config = setup(
            acp,
            "session/set_config_option",
            json!({"sessionId":session,"configId":key,"value":value}),
            killed,
            Some((session, context)),
        )
        .await?;
        if current(&config, key) != Some(value) {
            return Err(format!("AGY did not apply {key}: {value}"));
        }
    }
    Ok(current(&config, "thought_level").map(str::to_owned))
}

fn window(update: &Value) -> Option<(u64, u64)> {
    if update["sessionUpdate"] != "usage_update" {
        return None;
    }
    Some((
        update["used"].as_u64()?,
        update["size"].as_u64().filter(|s| *s > 0)?,
    ))
}

async fn setup(
    acp: &mut AcpProcess,
    method: &str,
    params: Value,
    killed: &AtomicBool,
    mut reading: Option<(&str, &mut Option<(u64, u64)>)>,
) -> Result<Value, String> {
    if killed.load(Ordering::SeqCst) {
        return Err("AGY interrupted".into());
    }
    let limit = match method {
        "session/new" => SESSION_NEW_TIMEOUT,
        "session/load" => SESSION_RESUME_TIMEOUT,
        _ => RPC_HANDSHAKE_TIMEOUT,
    };
    acp.routed(
        method,
        params,
        limit,
        killed,
        None,
        &mut |line| match line {
            AcpLine::AgentRequest { id, method, .. } => Some(decline(id, method)),
            // During load and config changes keep only matching window
            // snapshots. Never count prior turnUsage or replay transcript text.
            AcpLine::Notification { method, params } if method == "session/update" => {
                if let Some((session, target)) = reading.as_mut() {
                    if params["sessionId"] == *session {
                        if let Some(pair) = window(&params["update"]) {
                            **target = Some(pair);
                        }
                    }
                }
                None
            }
            _ => None,
        },
    )
    .await
}

fn prompt_blocks(req: &SendRequest, capabilities: &Value) -> Result<Vec<Value>, String> {
    if req.native_compact {
        if !req.images.is_empty() || req.session_id.is_none() {
            return Err("AGY compact requires an existing conversation and no attachments".into());
        }
        return Ok(vec![json!({"type":"text", "text":"/compact"})]);
    }
    if !req.images.is_empty()
        && capabilities.pointer("/promptCapabilities/image") != Some(&Value::Bool(true))
    {
        return Err("AGY ACP does not support image attachments".into());
    }
    let mut blocks = vec![json!({"type":"text","text":req.prompt})];
    for raw in &req.images {
        let (mime, data) = images::load_image(raw, &req.workspace)?;
        blocks.push(json!({"type":"image","mimeType":mime,"data":data}));
    }
    Ok(blocks)
}

#[derive(Default)]
struct View {
    tools: Tools,
    requests: HashSet<Value>,
    context: Option<(u64, u64)>,
    turn: Option<Value>,
}

impl View {
    fn update(&mut self, core: &TurnCore, state: &mut TurnState, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some(kind @ ("agent_message_chunk" | "agent_thought_chunk")) => {
                let Some(text) = update
                    .pointer("/content/text")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    return;
                };
                let event = if kind == "agent_message_chunk" {
                    EngineEvent::Delta(text.into())
                } else {
                    EngineEvent::Thinking(text.into())
                };
                core.dispatch_event(state, event);
            }
            Some("tool_call" | "tool_call_update") => {
                for event in self.tools.update(update) {
                    core.dispatch_event(state, event);
                }
            }
            Some("usage_update") => {
                if let Some((used, size)) = window(update) {
                    self.context = Some((used, size));
                    state.push(
                        &core.sink,
                        &core.run_id,
                        "agy",
                        "agy_usage",
                        json!({"used":used,"size":size}),
                    );
                }
                if let Some(usage) = update
                    .pointer("/_meta/antigravity/turnUsage")
                    .and_then(billing)
                {
                    self.turn = Some(usage);
                }
            }
            _ => {}
        }
    }

    fn route(
        &mut self,
        core: &TurnCore,
        state: &mut TurnState,
        session: &str,
        line: &AcpLine,
    ) -> Option<Value> {
        match line {
            AcpLine::Notification { method, params }
                if method == "session/update" && params["sessionId"] == session =>
            {
                self.update(core, state, &params["update"]);
            }
            AcpLine::AgentRequest { id, method, params } => {
                if !self.requests.insert(id.clone()) {
                    return None;
                }
                if params["sessionId"] != session || !core.sink.is_chat() {
                    return Some(decline(id, method));
                }
                let Some((request_id, input)) = agy_questions::project(method, id, params) else {
                    return Some(decline(id, method));
                };
                let tool_use_id = params
                    .get("toolCallId")
                    .or_else(|| params.pointer("/toolCall/toolCallId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                core.dispatch_event(
                    state,
                    EngineEvent::Question {
                        request_id,
                        tool_use_id,
                        input,
                    },
                );
            }
            _ => {}
        }
        None
    }

    fn usage(&mut self, result: &Value) -> Option<Value> {
        // Both frames describe the same *whole* turn. Publish one usage
        // event; the done payload mirrors it for non-streaming consumers.
        let mut usage = billing(&result["usage"]).or_else(|| self.turn.take())?;
        if let Some((used, size)) = self.context {
            usage["context_usage"] = json!({"input_tokens":used,"model_context_window":size});
            usage["model_context_window"] = json!(size);
        }
        Some(usage)
    }
}

fn billing(raw: &Value) -> Option<Value> {
    // Cache reads are outside input; thoughtTokens are already in output.
    // Do not convert a missing counter to zero or infer dollars from usage.
    let mut usage = json!({});
    for (src, dst) in [
        ("inputTokens", "input_tokens"),
        ("outputTokens", "output_tokens"),
        ("cachedReadTokens", "cache_read_input_tokens"),
        ("cachedWriteTokens", "cache_creation_input_tokens"),
        ("totalTokens", "total_tokens"),
    ] {
        if let Some(n) = raw[src].as_u64() {
            usage[dst] = json!(n);
        }
    }
    (!usage.as_object()?.is_empty()).then_some(usage)
}

async fn exchange(
    core: &TurnCore,
    state: &mut TurnState,
    acp: &mut AcpProcess,
    req: &SendRequest,
    killed: &AtomicBool,
    pid: u32,
) -> Result<Option<Value>, String> {
    let init = setup(
        acp,
        "initialize",
        json!({
            "protocolVersion":1,
            "clientCapabilities":{"elicitation":{"form":{}}},
            "clientInfo":{"name":"ccgui","version":env!("CARGO_PKG_VERSION")}
        }),
        killed,
        None,
    )
    .await?;
    if init["protocolVersion"] != 1 {
        return Err("Unsupported AGY ACP protocol".into());
    }
    let blocks = prompt_blocks(req, &init["agentCapabilities"])?;
    let mut params = json!({"cwd":req.workspace,"mcpServers":[]});
    let method = if let Some(id) = req.session_id.as_deref() {
        params["sessionId"] = json!(id);
        "session/load"
    } else {
        "session/new"
    };
    let mut view = View::default();
    let config = setup(
        acp,
        method,
        params,
        killed,
        req.session_id.as_deref().map(|s| (s, &mut view.context)),
    )
    .await?;
    let session = match req.session_id.as_deref() {
        Some(id)
            if config
                .get("sessionId")
                .is_none_or(|returned| returned == id) =>
        {
            id.to_owned()
        }
        Some(_) => return Err("AGY loaded a different conversation".into()),
        None => config["sessionId"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or("Missing AGY sessionId")?
            .to_owned(),
    };
    core.dispatch_event(state, EngineEvent::SessionId(session.clone()));
    if let Some(tier) = agy_snapshot::tier(&config) {
        state.push(
            &core.sink,
            &core.run_id,
            "agy",
            "agy_usage",
            json!({"tier":tier}),
        );
    }
    let effort = configure(acp, &session, req, config, killed, &mut view.context).await?;
    if killed.load(Ordering::SeqCst) {
        return Err("AGY interrupted".into());
    }
    core.dispatch_event(
        state,
        EngineEvent::Launch {
            model: req.model.clone(),
            effort,
            comparison_model: None,
            reports_served: false,
        },
    );
    if let Some((used, size)) = view.context {
        state.push(
            &core.sink,
            &core.run_id,
            "agy",
            "agy_usage",
            json!({"used":used,"size":size}),
        );
    }
    if req.native_compact {
        core.dispatch_event(
            state,
            EngineEvent::Compaction {
                active: true,
                reason: None,
            },
        );
    }
    let response = acp
        .routed(
            "session/prompt",
            json!({"sessionId":session, "prompt":blocks}),
            Duration::from_secs(3600),
            killed,
            None,
            &mut |line| view.route(core, state, &session, line),
        )
        .await;
    if req.native_compact {
        core.dispatch_event(
            state,
            EngineEvent::Compaction {
                active: false,
                reason: None,
            },
        );
    }
    // We own the stop handshake: cancel both the prompt and every open
    // server request, not just the outer RPC.
    if killed.load(Ordering::SeqCst) || response.is_err() {
        let _ = timeout(
            Duration::from_secs(1),
            cancel(acp, core, state, &session, pid),
        )
        .await;
    }
    let result = response?;
    match result["stopReason"].as_str() {
        Some("end_turn") => Ok(view.usage(&result)),
        Some("cancelled") if killed.load(Ordering::SeqCst) => Ok(None),
        Some(reason) => Err(format!("AGY stopped: {reason}")),
        None => Err("AGY did not confirm prompt completion".into()),
    }
}

async fn cancel(
    acp: &mut AcpProcess,
    core: &TurnCore,
    state: &mut TurnState,
    session: &str,
    pid: u32,
) {
    let _ = acp
        .write_line(&jsonrpc_notification(
            "session/cancel",
            json!({"sessionId":session}),
        ))
        .await;
    // A successor may already own the session alias. Target the original
    // virtual process and send declines only for cards we actually settled.
    let Some(entry) = core
        .registry
        .entry_for_run(&core.run_id, pid, Some(session))
    else {
        return;
    };
    let contexts: Vec<_> = entry
        .questions
        .lock()
        .map(|items| {
            items
                .iter()
                .filter_map(|(id, input)| Some((id.clone(), input.get("agyAcp")?.clone())))
                .collect()
        })
        .unwrap_or_default();
    let settled = super::reader::settle_entry_cards(core, state, &entry);
    let replies = contexts
        .into_iter()
        .filter(|(id, _)| settled.contains(id))
        .filter_map(|(_, context)| agy_questions::answer_frame(&context, None).ok());
    for reply in replies {
        let _ = acp.write_line(&reply).await;
    }
}

pub(super) async fn run_acp_turn(
    core: TurnCore,
    req: SendRequest,
    mut built: BuiltCommand,
    killed: Arc<AtomicBool>,
    pid: u32,
) {
    let _artifacts = super::send::LaunchArtifacts::take(&mut built);
    let guard = VirtualRunGuard::new(core.registry.clone(), core.run_id.clone(), pid);
    let mut state = TurnState::new(req.session_id.clone());
    #[cfg(any(windows, test))]
    {
        state.new_agy_workspace = super::agy::creation_workspace("agy", &req, false);
    }
    let result = async {
        if killed.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let mut spawned = spawn_piped_acp(&mut built.command, "agy", &req.workspace)?;
        core.registry
            .set_stdin(&core.run_id, spawned.acp.stdin.clone());
        let result = exchange(&core, &mut state, &mut spawned.acp, &req, &killed, pid).await;
        super::reader::settle_pending_cards(&core, &mut state, pid);
        // EOF lets AGY commit native history. An unresponsive CLI must not
        // retain a session lease or leave a tree running after cancellation.
        *spawned.acp.stdin.lock().await = None;
        if timeout(Duration::from_secs(2), spawned.child.wait())
            .await
            .is_err()
        {
            super::qoder_session::teardown(&mut spawned.child).await;
        }
        result
    }
    .await;
    let (outcome, usage) = match result {
        Ok(usage) => (Ok(()), usage),
        Err(error) => (Err(error), None),
    };
    if !killed.load(Ordering::SeqCst) {
        if let Some(data) = usage.clone() {
            core.dispatch_event(&mut state, EngineEvent::Usage(data));
        }
    }
    super::qoder_session::finish_acp_turn(&core, &mut state, &killed, outcome, usage);
    drop(guard);
    core.sink.flush();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{agy::tests::req, agy::AgyEngine, Engine, ProcessRegistry};
    use crate::event_sink::{Emit, EventSink};
    use std::sync::Mutex;

    #[test]
    fn agy_sends_are_exclusive_until_reservations_are_released() {
        let registry = ProcessRegistry::default();
        let reserve =
            |run| super::super::reserve_chat_run(&registry, "agy", Some("s"), run, false, None);
        let (token, _) = reserve("first").unwrap();
        assert!(reserve("second").is_err());
        registry.release_launch("first", &token);
        assert!(reserve("second").is_ok());
    }

    #[test]
    fn compact_uses_only_the_native_command_and_images_require_capability() {
        let mut request = req(None);
        request.session_id = Some("native".into());
        request.native_compact = true;
        request.prompt = "/compact\n\n[CCGUI internal request-tail]\nignored".into();
        assert_eq!(
            prompt_blocks(&request, &Value::Null).unwrap(),
            [json!({"type":"text","text":"/compact"})]
        );
        request.images.push("data:image/png;base64,Zm9v".into());
        assert!(prompt_blocks(&request, &Value::Null).is_err());
        request.native_compact = false;
        assert!(prompt_blocks(&request, &Value::Null).is_err());
        let blocks =
            prompt_blocks(&request, &json!({"promptCapabilities":{"image":true}})).unwrap();
        assert_eq!(
            blocks[1],
            json!({"type":"image","mimeType":"image/png","data":"Zm9v"})
        );
    }

    #[test]
    fn context_does_not_generate_billing_and_cache_is_not_double_counted() {
        let mut view = View {
            context: Some((0, 1048576)),
            ..View::default()
        };
        assert!(view.usage(&json!({"stopReason":"end_turn"})).is_none());
        let raw = json!({"inputTokens":2200,"outputTokens":35,"cachedReadTokens":11614,
                        "cachedWriteTokens":0,"thoughtTokens":29,"totalTokens":13849});
        view.turn = billing(&raw);
        let usage = view.usage(&json!({"usage":raw})).unwrap();
        assert_eq!(usage["input_tokens"], 2200);
        assert_eq!(usage["output_tokens"], 35);
        assert_eq!(usage["cache_read_input_tokens"], 11614);
        assert_eq!(usage["total_tokens"], 13849);
        assert_eq!(usage["context_usage"]["input_tokens"], 0);
        assert!(billing(&json!({"inputTokens":-1,"cachedReadTokens":"1"})).is_none());
    }

    // Real pipes, fake child: no account, network, existing conversation or
    // external shell. Keep this fixture strict about config order and ids.
    const SERVER: &str = r#"
const assert=require('node:assert/strict'), fs=require('node:fs');
const send=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}));
const scenario=process.argv[1], receipt=process.argv[2];
const opts=[['model','a',['a','b']],['thought_level','low',['low','high']],['mode','default',['default','accept-edits']]];
const config=()=>({configOptions:opts.map(([id,currentValue,values])=>({id,currentValue,options:values.map(value=>({value}))}))});
const update=(u,sessionId='native')=>send({method:'session/update',params:{sessionId,update:u}});
const text=(text,id)=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}},id);
let prompt, cancel=false, answers=0;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params,result}=JSON.parse(line);
 const ok=result=>send({id,result});
 switch(method){
 case 'initialize':
   assert.deepEqual(params.clientCapabilities.elicitation,{form:{}});
   return ok({protocolVersion:1,agentCapabilities:{}});
 case 'session/load':
   assert.equal(params.sessionId,'native');text('old!');
   update({sessionUpdate:'usage_update',used:12,size:500,_meta:{antigravity:{turnUsage:{totalTokens:999}}}});
   if(scenario==='badLoad')return send({id,error:{code:-32002,message:'missing'}});
   return ok({...config(),_meta:{antigravity:{tier:{name:'Test'}}}});
 case 'session/new':
   assert.equal(scenario,'new');return ok({...config(),sessionId:'native'});
 case 'session/set_config_option':{
   const option=opts.find(v=>v[0]===params.configId);
   if(params.configId==='thought_level')assert.equal(opts[0][1],'b');
   option[1]=params.value;return ok(config());
 }
 case 'session/prompt':{
   assert.equal(params.sessionId,'native');
   assert.deepEqual(opts.map(v=>v[1]),['b','high','accept-edits']);
   assert.equal(prompt,undefined);prompt=id;
   fs.appendFileSync(receipt,'sent');
   if(scenario==='eof')process.exit(2);
   text('wrong!','other');text(' 中');text('🙂\n');
   update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'why'}});
   const usage={inputTokens:10,outputTokens:4,totalTokens:14};
   update({sessionUpdate:'usage_update',used:100,size:500,_meta:{antigravity:{turnUsage:usage}}});
   if(scenario==='new')return ok({stopReason:'end_turn',usage});
   const req={id:'approve',method:'session/request_permission',params:{sessionId:'native',
     toolCall:{toolCallId:'tool-1',kind:'execute',args:{CommandLine:'echo test'}},
     options:[{optionId:'opaque',kind:'reject_once'},{optionId:'yes',kind:'allow_once'}]}};
   send(req);send(req);return;
 }
 case 'session/cancel':cancel=true;return;
 case undefined:
   assert.equal(id,'approve');assert.equal(++answers,1);
   if(scenario==='cancel'){
     assert.equal(cancel,true);assert.equal(result.outcome.outcome,'cancelled');
     fs.appendFileSync(receipt,'cancelled');return;
   }
   assert.deepEqual(result.outcome,{outcome:'selected',optionId:'opaque'});
   fs.appendFileSync(receipt,'denied');return send({id:prompt,result:{stopReason:'end_turn'}});
 default:process.exit(3);
 }
});
"#;

    #[derive(Default)]
    struct Recorder(Mutex<Vec<Value>>);

    impl Emit for Recorder {
        fn emit_json(&self, _: &str, raw: &str) {
            self.0
                .lock()
                .unwrap()
                .extend(serde_json::from_str::<Vec<Value>>(raw).unwrap());
        }
    }

    async fn replay(scenario: &str) -> Vec<Value> {
        let mut request = req(Some("auto"));
        let dir = std::env::temp_dir().join(format!("agy-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let receipt = dir.join("receipt");
        request.workspace = dir.clone();
        request.model = Some("b-high".into());
        request.effort = Some("low".into());
        if scenario != "new" {
            request.session_id = Some("native".into());
        }
        let mut built = AgyEngine.host_command(&request, "agy").unwrap();
        built.command = tokio::process::Command::new("node");
        built.command.args(["-e", SERVER, scenario]).arg(&receipt);
        let events = Arc::new(Recorder::default());
        let registry = Arc::new(ProcessRegistry::default());
        let killed = Arc::new(AtomicBool::new(false));
        let run_id = uuid::Uuid::new_v4().to_string();
        let entry = ChildEntry {
            child: None,
            pid: super::super::next_virtual_pid(),
            run_id: run_id.clone(),
            killed: killed.clone(),
            reader_abort: Arc::new(Default::default()),
            stdin: None,
            questions: Arc::new(Default::default()),
            plans: Arc::new(Default::default()),
        };
        registry.insert(run_id.clone(), entry.clone());
        if request.session_id.is_some() {
            registry.insert_alias("native".into(), entry.clone());
        }
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = EventSink::with_engine_observer(
            events.clone(),
            Arc::new(move |event| {
                if event["kind"] == "question" {
                    tx.send(event["data"].clone()).unwrap();
                }
            }),
        );
        let core = TurnCore {
            sink,
            registry: registry.clone(),
            engine_id: "agy".into(),
            run_id: run_id.clone(),
            db: None,
            followup: None,
        };
        let task = tokio::spawn(run_acp_turn(core, request, built, killed, entry.pid));
        if matches!(scenario, "deny" | "cancel") {
            let card = timeout(Duration::from_secs(10), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(card["input"].get("agyAcp").is_none());
            let id = card["requestId"].as_str().unwrap();
            let alias = registry.get("native").unwrap();
            let ctx = alias.questions.lock().unwrap()[id]["agyAcp"].clone();
            if scenario == "cancel" {
                assert!(registry.kill("native"));
            } else {
                answer(&alias, id, &ctx, Some(&json!({"decision":"reject_once"})))
                    .await
                    .unwrap();
            }
            assert!(
                answer(&alias, id, &ctx, Some(&json!({"decision":"allow_once"})))
                    .await
                    .is_err()
            );
        }
        timeout(Duration::from_secs(12), task)
            .await
            .unwrap()
            .unwrap();
        assert!(registry.get("native").is_none() && registry.get(&run_id).is_none());
        let wire = std::fs::read_to_string(&receipt).unwrap_or_default();
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(
            wire,
            match scenario {
                "cancel" => "sentcancelled",
                "deny" => "sentdenied",
                "badLoad" => "",
                _ => "sent",
            }
        );
        let captured = events.0.lock().unwrap().clone();
        captured
    }

    #[tokio::test]
    async fn new_and_loaded_session_stream_once_and_reply_to_original_request() {
        for case in ["new", "deny"] {
            let events = replay(case).await;
            let count = |k: &str| events.iter().filter(|e| e["kind"] == k).count();
            assert_eq!(count("question"), usize::from(case == "deny"));
            assert_eq!(count("done"), 1);
            assert_eq!(count("error"), 0);
            assert_eq!(count("usage"), 1);
            assert_eq!(count("thinking"), 1);
            assert!(events
                .iter()
                .any(|e| e["kind"] == "launch" && e["data"]["effort"] == "high"));
            if case == "deny" {
                assert!(events
                    .iter()
                    .any(|e| e["kind"] == "agy_usage" && e["data"]["used"] == 12));
                assert!(events
                    .iter()
                    .any(|e| e["kind"] == "agy_usage" && e["data"]["tier"] == "Test"));
            }
            assert_eq!(
                events
                    .iter()
                    .filter(|e| e["kind"] == "delta")
                    .map(|e| e["data"].as_str().unwrap())
                    .collect::<String>(),
                " 中🙂\n"
            );
            let usage = &events.last().unwrap()["data"]["usage"];
            assert_eq!(usage["total_tokens"], 14);
            assert_eq!(usage["context_usage"]["input_tokens"], 100);
        }
    }

    #[tokio::test]
    async fn cancel_settles_open_card_before_done() {
        let events = replay("cancel").await;
        let kinds: Vec<_> = events.iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert!(
            kinds.ends_with(&["question", "question_settled", "done"]),
            "{kinds:?}"
        );
    }

    #[tokio::test]
    async fn load_failure_and_mid_prompt_eof_never_retry_or_fake_completion() {
        for case in ["badLoad", "eof"] {
            let events = replay(case).await;
            assert_eq!(events.last().unwrap()["kind"], "error");
            assert!(!events.iter().any(|e| e["kind"] == "done"));
        }
    }
}
