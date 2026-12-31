//! Experimental, opt-in local bridge for an explicitly shared Firefox/Zen tab.
//! Extension-owned observations and optional trusted BiDi input share one tab lease.
#![recursion_limit = "512"]
mod bidi;
mod keys;
mod measurement;
mod operation_contracts;
mod session_recovery;
mod tab_relay;
mod tool_catalog;
mod trace;
mod trusted_input;
use anyhow::{anyhow, bail, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
    sync::{mpsc, oneshot, Mutex},
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        handshake::server::{ErrorResponse, Request, Response},
        Message,
    },
};

type Pending = HashMap<u64, oneshot::Sender<Result<Value, String>>>;
struct ExtensionConnection {
    sender: mpsc::UnboundedSender<Value>,
    scoped_reads: bool,
}

/// The page did not answer in time and may still carry out the request.
#[derive(Debug)]
struct TimedOut(&'static str);
impl std::fmt::Display for TimedOut {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for TimedOut {}

/// The program that an agent runs in.
#[derive(Clone, Default)]
struct Host {
    name: Option<String>,
    /// It can put a question to the person during a tool call.
    asks: bool,
}
impl Host {
    fn from_initialize(params: &Value) -> Self {
        Self {
            name: params["clientInfo"]["name"].as_str().map(str::to_owned),
            asks: params["capabilities"]["elicitation"].is_object(),
        }
    }
}

struct Bridge {
    token: String,
    port: u16,
    connection: Mutex<Option<ExtensionConnection>>,
    pending: Mutex<Pending>,
    next_id: AtomicU64,
    traces: Mutex<HashMap<u64, trace::Recorder>>,
    trusted: trusted_input::Controller,
    build: tab_relay::Build,
    clients: AtomicUsize,
    /// The region of each client's last snapshot, in which its actions report changes.
    observed: Mutex<HashMap<u64, Value>>,
    /// What each client said about itself when it connected.
    hosts: Mutex<HashMap<u64, Host>>,
    /// Until when a paired add-on may still be on its way after the relay started.
    extension_expected_until: Option<tokio::time::Instant>,
}
impl Bridge {
    fn new(token: String, port: u16) -> Self {
        Self {
            token,
            port,
            connection: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            traces: Mutex::new(HashMap::new()),
            trusted: trusted_input::Controller::default(),
            build: tab_relay::build(),
            clients: AtomicUsize::new(0),
            observed: Mutex::new(HashMap::new()),
            hosts: Mutex::new(HashMap::new()),
            extension_expected_until: None,
        }
    }

    async fn call_session(
        &self,
        session_id: u64,
        method: &str,
        ref_: Option<&str>,
        value: Option<&str>,
    ) -> Result<Value> {
        if !method.starts_with("release") {
            self.extension_connected().await;
        }
        // Up to 0.3.1 the add-on refuses commands while it saves the pairing, before
        // it looks at them, so sending the command again cannot repeat an action.
        let give_up = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            match self.request(session_id, method, ref_, value).await {
                Err(error)
                    if error.to_string() == "Browser connection was revoked."
                        && tokio::time::Instant::now() < give_up =>
                {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                result => return result,
            }
        }
    }

    async fn request(
        &self,
        session_id: u64,
        method: &str,
        ref_: Option<&str>,
        value: Option<&str>,
    ) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (send, recv) = oneshot::channel();
        let client = self
            .hosts
            .lock()
            .await
            .get(&session_id)
            .and_then(|host| host.name.clone());
        let message = json!({"id":id,"session":session_id,"method":method,"ref":ref_,"value":value,"client":client});
        {
            // Register and send while holding the connection lock so disconnect
            // cannot drain the pending table between those two operations.
            let connection = self.connection.lock().await;
            let Some(connection) = connection.as_ref() else {
                if self.reconnecting() {
                    bail!("The paired browser is still reconnecting, which can take a minute after a long break. No browser action dispatched. Try again shortly, or choose Connect in the Callisto extension.");
                }
                return Err(disconnected());
            };
            self.pending.lock().await.insert(id, send);
            if connection.sender.send(message).is_err() {
                self.pending.lock().await.remove(&id);
                bail!("The Firefox extension disconnected");
            }
        }
        let result = tokio::time::timeout(
            Duration::from_secs(if method == "handoff" || method == "demonstrate" {
                125
            } else if method == "run" {
                // Several hosts give up on a tool call after 60 seconds.
                55
            } else if method == "page" {
                25
            } else if method == "extract" {
                40
            } else {
                15
            }),
            recv,
        )
        .await;
        self.pending.lock().await.remove(&id);
        match result {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(error))) => Err(anyhow!(error)),
            Ok(Err(_)) => Err(anyhow!("The Firefox extension disconnected")),
            Err(_) => bail!(TimedOut("Request timed out waiting for the tab; the action may have completed. Inspect the page before retrying.")),
        }
    }

    /// Whether the add-on is connected. Without a relay it retries only every 30
    /// seconds, so give it that long to notice a relay that has just started.
    async fn extension_connected(&self) -> bool {
        loop {
            if self.connection.lock().await.is_some() {
                return true;
            }
            if self
                .extension_expected_until
                .is_none_or(|until| tokio::time::Instant::now() >= until)
            {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Firefox delays connections that failed often: after ten minutes without a relay
    /// the add-on needed 56 seconds. A call cannot wait that long in every host.
    fn reconnecting(&self) -> bool {
        self.extension_expected_until
            .is_some_and(|until| tokio::time::Instant::now() < until + Duration::from_secs(60))
    }

    /// Refuses what the connected add-on cannot do before the first step of a plan runs.
    async fn check_extension(&self, name: &str, args: &Value) -> Result<()> {
        if !["callisto_pair", "callisto_input", "callisto_trace"].contains(&name) {
            self.extension_connected().await;
        }
        let connection = self.connection.lock().await;
        if connection.as_ref().is_none_or(|c| c.scoped_reads) {
            return Ok(());
        }
        let steps = args["steps"].as_array().or(args["actions"].as_array());
        let missing = match steps {
            Some(steps) => steps.iter().find_map(|step| {
                missing_in_0_3_1(step["action"].as_str().unwrap_or_default(), step)
            }),
            None => missing_in_0_3_1(name.trim_start_matches("callisto_"), args),
        };
        if let Some((what, instead)) = missing {
            bail!("The connected Callisto extension cannot {what}. {instead}Update and reload the extension to use this. No browser action dispatched.");
        }
        Ok(())
    }
}

/// What the add-on published as 0.3.1 lacks, with an alternative. It does not
/// send `scopedReads` when it pairs; every later add-on does.
fn missing_in_0_3_1(action: &str, args: &Value) -> Option<(&'static str, &'static str)> {
    match action {
        "read" => Some(("read passages", "Use find, or page with action text. ")),
        "wait_for" if args.get("selector").is_some() && args.get("text").is_some() => Some((
            "wait for text within a selector",
            "Wait for the text or the selector alone. ",
        )),
        "wait_for"
            if ["hidden", "detached"]
                .iter()
                .any(|state| args["state"] == *state)
                && args.get("selector").is_none() =>
        {
            Some((
                "wait for text to disappear",
                "Wait for a selector with this state. ",
            ))
        }
        "snapshot" if args["focus"].as_str().is_some_and(|focus| focus != "all") => {
            Some(("focus a snapshot", "Use selector or query. "))
        }
        "browser" if args.get("tab_name").is_some() => {
            Some(("name tabs", "Use a tab_id from tabs_list. "))
        }
        "drag" => Some(("drag", "")),
        "recording" => Some(("record interactions", "")),
        "demonstrate" => Some(("record a demonstration", "Use handoff. ")),
        _ => None,
    }
}

/// Step form that every published add-on understands: input actions name their
/// target kind, extract fields are inside `spec`, and keys have their DOM names.
fn wire_step(step: &Value) -> Value {
    let mut wire = step.clone();
    match step["action"].as_str().unwrap_or_default() {
        action @ ("click" | "fill" | "submit" | "select" | "check" | "hover") => {
            let target = if step.get("ref").is_some() {
                "ref"
            } else {
                "role"
            };
            wire["action"] = json!(format!("{action}_{target}"));
            wire
        }
        "extract" => {
            wire.as_object_mut().unwrap().remove("action");
            json!({"action":"extract","spec":wire})
        }
        "press" => {
            wire["key"] = json!(keys::dom_chord(step["key"].as_str().unwrap_or_default()));
            wire
        }
        _ => wire,
    }
}

/// JavaScript can cut a string inside an emoji. JSON then carries half of a
/// surrogate pair, which serde_json rejects along with the whole reply.
fn parse_reply(message: &str) -> Option<Value> {
    serde_json::from_str(message).ok().or_else(|| {
        let unit = |at: usize| {
            let escape = message.get(at..at + 6)?.strip_prefix("\\u")?;
            u16::from_str_radix(escape, 16).ok()
        };
        let mut repaired = String::with_capacity(message.len());
        let mut at = 0;
        while let Some(next) = message[at..].find('\\').map(|offset| at + offset) {
            repaired += &message[at..next];
            let length = match (unit(next), unit(next + 6)) {
                (Some(0xD800..=0xDBFF), Some(0xDC00..=0xDFFF)) => 12,
                (Some(0xD800..=0xDFFF), _) => {
                    repaired += "\\ufffd";
                    at = next + 6;
                    continue;
                }
                _ => 2,
            };
            repaired += message.get(next..next + length)?;
            at = next + length;
        }
        repaired += &message[at..];
        serde_json::from_str(&repaired).ok()
    })
}

fn disconnected() -> anyhow::Error {
    anyhow!("The browser is not connected. Start Zen or Firefox and choose Connect in the Callisto extension. Use callisto_pair if the extension needs a new pairing code.")
}

async fn serve_socket(socket: TcpStream, bridge: Arc<Bridge>) {
    let ws = tokio::time::timeout(
        Duration::from_secs(5),
        accept_hdr_async(socket, |request: &Request, response: Response| {
            let origin = request
                .headers()
                .get("origin")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if !origin.starts_with("moz-extension://") {
                let mut error =
                    ErrorResponse::new(Some("Firefox extension origin required".into()));
                *error.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::FORBIDDEN;
                return Err(error);
            }
            Ok(response)
        }),
    )
    .await;
    let Ok(Ok(mut ws)) = ws else {
        return;
    };
    let Ok(Some(Ok(Message::Text(message)))) =
        tokio::time::timeout(Duration::from_secs(5), ws.next()).await
    else {
        return;
    };
    if message.len() > 1024 {
        return;
    }
    let Ok(auth) = serde_json::from_str::<Value>(&message) else {
        return;
    };
    if auth.get("type").and_then(Value::as_str) != Some("pair")
        || auth.get("token").and_then(Value::as_str) != Some(bridge.token.as_str())
    {
        return;
    }
    if auth.get("protocol").and_then(Value::as_u64) != Some(2) {
        let _=ws.send(Message::Text(json!({"type":"pairing_error","message":"Callisto protocol mismatch. Update both the browser extension and runtime."}).to_string().into())).await;
        return;
    }
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    {
        let mut connection = bridge.connection.lock().await;
        if connection.is_some() {
            return;
        }
        if ws
            .send(Message::Text(
                json!({"type":"paired","protocol":2}).to_string().into(),
            ))
            .await
            .is_err()
        {
            return;
        }
        *connection = Some(ExtensionConnection {
            sender: tx,
            scoped_reads: auth["scopedReads"] == true,
        });
    }
    loop {
        tokio::select! {
            request = rx.recv() => match request {
                Some(request) => if ws.send(Message::Text(request.to_string().into())).await.is_err() { break; },
                None => break,
            },
            incoming = ws.next() => {
                let Some(Ok(Message::Text(message))) = incoming else { break; };
                if message.len() > 20_000_000 { break; }
                let Some(response) = parse_reply(&message) else { continue; };
                if response["type"]=="lease_revoked" {if let Some(lease)=response["lease_id"].as_str(){bridge.trusted.revoke(lease).await;}continue;}
                let Some(id) = response.get("id").and_then(Value::as_u64) else { continue; };
                if let Some(waiter) = bridge.pending.lock().await.remove(&id) {
                    let value = match response.get("error").and_then(Value::as_str) {
                        Some(error) => Err(error.to_owned()),
                        None => Ok(response.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = waiter.send(value);
                }
            }
        }
    }
    let mut connection = bridge.connection.lock().await;
    *connection = None;
    for (_, waiter) in std::mem::take(&mut *bridge.pending.lock().await) {
        let _ = waiter.send(Err("The Firefox extension disconnected".into()));
    }
    drop(connection);
    bridge.trusted.reset().await;
}

fn text(value: Value) -> Value {
    if let Some(data_url) = value.get("dataUrl").and_then(Value::as_str) {
        for mime in ["image/jpeg", "image/png"] {
            if let Some(data) = data_url.strip_prefix(&format!("data:{mime};base64,")) {
                let mut metadata = value.clone();
                metadata.as_object_mut().unwrap().remove("dataUrl");
                return json!({"content":[{"type":"image","mimeType":mime,"data":data},{"type":"text","text":metadata.to_string()}]});
            }
        }
    }
    json!({"content":[{"type":"text","text":value.to_string()}]})
}

fn failure(error: anyhow::Error) -> Value {
    let mut reply = json!({"isError":true,"content":[{"type":"text","text":error.to_string()}]});
    if let Some(invalid) = error.downcast_ref::<operation_contracts::Invalid>() {
        reply["structuredContent"] = invalid.details();
    }
    reply
}
async fn call_tool(bridge: &Bridge, session_id: u64, name: &str, args: &Value) -> Result<Value> {
    let normalized = operation_contracts::normalize(name, args)?;
    let args = &normalized;
    bridge.check_extension(name, args).await?;
    if name == "callisto_trace" {
        return match args["action"].as_str().unwrap_or("") {
            "start" => {
                let mut traces = bridge.traces.lock().await;
                if traces.contains_key(&session_id) {
                    bail!("A trace is already active for this session");
                }
                let recorder = trace::Recorder::start(args)?;
                let result = recorder.status();
                traces.insert(session_id, recorder);
                Ok(result)
            }
            "status" => Ok(bridge
                .traces
                .lock()
                .await
                .get(&session_id)
                .map(|r| r.status())
                .unwrap_or(json!({"active":false}))),
            "checkpoint" => {
                let result = trace_checkpoint(bridge, session_id).await;
                if result.is_err() {
                    if let Some(r) = bridge.traces.lock().await.get_mut(&session_id) {
                        r.capture_failed();
                    }
                }
                result
            }
            "stop" => {
                if !bridge.traces.lock().await.contains_key(&session_id) {
                    bail!("No active trace");
                }
                let har = bridge
                    .call_session(session_id, "network", None, Some("{\"action\":\"export\"}"))
                    .await;
                let mut recorder = bridge
                    .traces
                    .lock()
                    .await
                    .remove(&session_id)
                    .ok_or_else(|| anyhow!("No active trace"))?;
                if let Ok(har) = har {
                    recorder.artifact(
                        "network.har",
                        "har-1.2",
                        &serde_json::to_vec_pretty(&har)?,
                    )?;
                }
                recorder.stop()
            }
            _ => bail!("Unsupported trace action"),
        };
    }
    let started = std::time::Instant::now();
    let sequence = match bridge.traces.lock().await.get_mut(&session_id) {
        Some(r) => Some(r.begin(name, args)?),
        None => None,
    };
    let mut result = call_tool_inner(bridge, session_id, name, args).await;
    if let Ok(result) = &mut result {
        if reports_page(name, args) {
            // Several hosts give up on a tool call after 60 seconds.
            let left = Duration::from_secs(57).saturating_sub(started.elapsed());
            let work = page_after(bridge, session_id);
            // The action is done. Without this report the agent takes a snapshot instead.
            let page = match tokio::time::timeout(left.min(Duration::from_secs(8)), work).await {
                Ok(Err(error))
                    if ["did not load", "approval_needed: ", "The person refused"]
                        .iter()
                        .any(|reason| error.to_string().contains(reason)) =>
                {
                    Some(json!({"error":error.to_string()}))
                }
                other => other.ok().and_then(Result::ok),
            };
            if let Some(page) = page {
                if let Some(feedback) = result["feedback"].as_object_mut() {
                    feedback.remove("needs_observation");
                }
                result["page"] = page;
            }
        } else if name == "callisto_snapshot" {
            let mut region = args.clone();
            if let Some(region) = region.as_object_mut() {
                region.retain(|key, _| {
                    ["selector", "focus", "include_text", "retain_navigation"]
                        .contains(&key.as_str())
                });
            }
            bridge.observed.lock().await.insert(session_id, region);
        }
    }
    if let Some(sequence) = sequence {
        if let Some(recorder) = bridge.traces.lock().await.get_mut(&session_id) {
            let elapsed = started.elapsed().as_millis();
            let measured = recorder
                .metrics
                .record(name, args, result.as_ref().ok(), elapsed);
            recorder.finish_measured(
                sequence,
                result.is_ok(),
                elapsed,
                Some(serde_json::to_value(measured)?),
            )?;
        }
        if [
            "callisto_navigate",
            "callisto_click",
            "callisto_fill",
            "callisto_press",
            "callisto_submit",
            "callisto_page",
            "callisto_scroll",
            "callisto_batch",
            "callisto_run",
            "callisto_extract",
            "callisto_frame",
        ]
        .contains(&name)
        {
            // Evidence errors are reported explicitly without misreporting a
            // completed input as failed and encouraging an unsafe retry.
            if let Err(error) = trace_checkpoint(bridge, session_id).await {
                if let Some(r) = bridge.traces.lock().await.get_mut(&session_id) {
                    r.capture_failed();
                }
                eprintln!("Callisto trace checkpoint failed: {error}");
            }
        }
    }
    result
}

/// Whether an action should also return what it changed on the page. A run that ends
/// by reading or checking something already has its answer.
fn reports_page(name: &str, args: &Value) -> bool {
    match name {
        "callisto_navigate" | "callisto_click" | "callisto_fill" | "callisto_submit"
        | "callisto_press" | "callisto_select" | "callisto_check" | "callisto_hover"
        | "callisto_drag" => true,
        "callisto_run" => {
            let last = args["steps"].as_array().and_then(|steps| steps.last());
            !args["snapshot"].is_boolean()
                && !last.is_some_and(|step| {
                    ["read", "extract", "wait_for"]
                        .contains(&step["action"].as_str().unwrap_or_default())
                })
        }
        _ => false,
    }
}

/// Tabs that the page opened. The add-on reports each of them only once.
fn opened_tabs(feedback: &Value) -> Vec<Value> {
    feedback["opened_tabs"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

/// What changed since this client last looked, or the start of a new document.
async fn page_after(bridge: &Bridge, client: u64) -> Result<Value> {
    if !bridge
        .connection
        .lock()
        .await
        .as_ref()
        .is_some_and(|connection| connection.scoped_reads)
    {
        bail!("The add-on published as 0.3.1 cannot tell when a page has settled");
    }
    let started = tokio::time::Instant::now();
    let (mut seen, mut since) = (Value::Null, started);
    let mut opened = Vec::new();
    loop {
        // During a navigation this waits for the next document.
        let state = bridge
            .call_session(client, "page", None, Some("{\"action\":\"feedback\"}"))
            .await?;
        opened.extend(opened_tabs(&state));
        let version = json!([state["document_revision"], state["dom_version"]]);
        if version != seen {
            (seen, since) = (version, tokio::time::Instant::now());
        }
        if since.elapsed() >= Duration::from_millis(250)
            || started.elapsed() >= Duration::from_millis(1500)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let region = bridge.observed.lock().await.get(&client).cloned();
    let snapshot = |mut options: Value| async move {
        options["max_chars"] = json!(4000);
        bridge
            .call_session(client, "snapshot", None, Some(&options.to_string()))
            .await
    };
    let mut scoped = region.unwrap_or(json!({}));
    let whole_page = !["selector", "focus"]
        .iter()
        .any(|key| scoped.get(key).is_some_and(|value| value != "all"));
    scoped["diff"] = json!(true);
    let changes = match snapshot(scoped).await {
        Ok(changes) => changes,
        // The region is gone, for example a closed dialog.
        Err(_) => snapshot(json!({"diff":true})).await?,
    };
    let (view, mut page) = if changes["base_revision"].is_null() {
        let view = snapshot(json!({})).await?;
        let page = json!({"url":view["url"],"title":view["title"],"text":view["text"]});
        (view, page)
    } else {
        let text = changes["text"].as_str().unwrap_or_default();
        let page = json!({"changes":match (text.is_empty(), whole_page) {
            (false, _) => text,
            (true, true) => "none",
            (true, false) => "none in the region of your last snapshot",
        }});
        (changes, page)
    };
    if view["truncated"] == true {
        page["next_offset"] = view["next_offset"].clone();
        page["revision"] = view["revision"].clone();
    }
    if !opened.is_empty() {
        page["opened_tabs"] = json!(opened);
    }
    Ok(page)
}

async fn trace_checkpoint(bridge: &Bridge, session_id: u64) -> Result<Value> {
    let (snapshots, screenshots) = {
        let traces = bridge.traces.lock().await;
        let r = traces
            .get(&session_id)
            .ok_or_else(|| anyhow!("No active trace"))?;
        (r.snapshots, r.screenshots)
    };
    let snapshot = if snapshots {
        Some(
            bridge
                .call_session(
                    session_id,
                    "snapshot",
                    None,
                    Some("{\"preserve_refs\":true}"),
                )
                .await,
        )
    } else {
        None
    };
    let image = if screenshots {
        Some(
            bridge
                .call_session(
                    session_id,
                    "browser",
                    None,
                    Some("{\"action\":\"screenshot\",\"format\":\"png\"}"),
                )
                .await,
        )
    } else {
        None
    };
    let mut traces = bridge.traces.lock().await;
    let recorder = traces
        .get_mut(&session_id)
        .ok_or_else(|| anyhow!("Trace ended during checkpoint"))?;
    recorder.checkpoint(
        snapshot.as_ref().and_then(|r| r.as_ref().ok()),
        image.as_ref().and_then(|r| r.as_ref().ok()),
    )?;
    if snapshot.as_ref().is_some_and(|r| r.is_err()) || image.as_ref().is_some_and(|r| r.is_err()) {
        bail!("Some requested evidence could not be captured; available artifacts were saved");
    }
    Ok(recorder.status())
}

async fn run_trusted(bridge: &Bridge, client: u64, name: &str, args: &Value) -> Result<Value> {
    let batch = name == "callisto_batch";
    let steps = args[if batch { "actions" } else { "steps" }]
        .as_array()
        .ok_or_else(|| anyhow!("Run actions must be an array"))?;
    if steps.is_empty()
        || steps.len() > if batch { 10 } else { 40 }
        || args.to_string().len() > 200000
    {
        bail!("Invalid bounded run");
    }
    let started = std::time::Instant::now();
    let budget = Duration::from_secs(50);
    let mut result = json!({"completed":steps.len(),"trusted":true});
    let mut expected_lease = None;
    let mut opened = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        let action = step["action"]
            .as_str()
            .ok_or_else(|| anyhow!("Step action required"))?;
        let work = async {
            let binding = bridge
                .call_session(
                    client,
                    "input_prepare",
                    None,
                    Some(&json!({"action":"bind","nonce":trusted_input::nonce()}).to_string()),
                )
                .await?;
            let lease = binding["lease_id"]
                .as_str()
                .ok_or_else(|| anyhow!("Missing shared lease"))?
                .to_string();
            if expected_lease
                .as_ref()
                .is_some_and(|expected| expected != &lease)
            {
                bail!("Shared tab ownership changed during the run");
            }
            expected_lease = Some(lease.clone());
            let native = if [
                "click", "fill", "submit", "select", "check", "hover", "drag", "press",
            ]
            .contains(&action)
            {
                Some(action)
            } else {
                action
                    .strip_suffix("_ref")
                    .or_else(|| action.strip_suffix("_role"))
                    .filter(|action| {
                        ["fill", "click", "submit", "hover", "check", "select"].contains(action)
                    })
            };
            if let Some(native) = native {
                let mut input = step.clone();
                input["action"] = json!(native);
                input["expected_lease"] = json!(lease);
                let reply = bridge.trusted.execute(bridge, client, &input).await?;
                opened.extend(opened_tabs(&reply["feedback"]));
            } else if action == "extract" {
                result["extraction"] = bridge.trusted.extract(bridge, client, step).await?;
            } else if ["read", "wait_for"].contains(&action) {
                let observation = bridge
                    .call_session(client, "page", None, Some(&step.to_string()))
                    .await?;
                if action == "read" {
                    result["passage"] = observation;
                } else {
                    if observation["matched"] != true {
                        bail!("Wait did not confirm a match");
                    }
                    result["verification"] = json!({"step":index + 1,"matched":true});
                }
            } else {
                if !["navigate", "scroll", "wait"].contains(&action) {
                    bail!("Unsupported trusted run step");
                }
                let reply = bridge
                    .call_session(
                        client,
                        "run",
                        None,
                        Some(&json!({"steps":[step]}).to_string()),
                    )
                    .await?;
                opened.extend(opened_tabs(&reply["feedback"]));
            }
            Ok::<(), anyhow::Error>(())
        };
        match tokio::time::timeout(budget.saturating_sub(started.elapsed()), work).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                let message = format!(
                    "Run stopped at step {} ({action}); earlier actions may have completed: {error}",
                    index + 1
                );
                return Err(error.context(message));
            }
            Err(_) => {
                return Err(anyhow!(TimedOut("Run budget exceeded")).context(format!(
                    "Request timed out in trusted run at step {}; inspect before retrying",
                    index + 1
                )))
            }
        }
    }
    result["elapsed_ms"] = json!(started.elapsed().as_millis());
    result["feedback"] = bridge
        .call_session(client, "page", None, Some("{\"action\":\"feedback\"}"))
        .await
        .unwrap_or(json!({"unavailable":true,"needs_observation":true}));
    opened.extend(opened_tabs(&result["feedback"]));
    if !opened.is_empty() {
        result["feedback"]["opened_tabs"] = json!(opened);
    }
    if batch || args["snapshot"] == true {
        result["snapshot"] = bridge.call_session(client, "snapshot", None, None).await?;
    }
    Ok(result)
}

async fn call_tool_inner(
    bridge: &Bridge,
    session_id: u64,
    name: &str,
    args: &Value,
) -> Result<Value> {
    if [
        "callisto_console",
        "callisto_dialog",
        "callisto_emulate",
        "callisto_webmcp",
        "callisto_screenshot_diff",
    ]
    .contains(&name)
        || (name == "callisto_screenshot"
            && (bridge.trusted.enabled(session_id)
                || args["full_page"] == true
                || args.get("clip").is_some()))
    {
        return bridge.trusted.runtime(bridge, session_id, name, args).await;
    }
    if ["callisto_recording", "callisto_demonstrate"].contains(&name) {
        let method = if name == "callisto_demonstrate" {
            "demonstrate"
        } else {
            "page"
        };
        let mut input = args.clone();
        if method == "page" {
            input["action"] = json!("recording");
            input["operation"] = args["action"].clone();
        }
        return bridge
            .call_session(session_id, method, None, Some(&input.to_string()))
            .await;
    }
    if name == "callisto_page"
        && !matches!(
            args["action"].as_str(),
            Some("scroll" | "hover" | "select" | "check" | "text" | "find")
        )
    {
        bail!("Unsupported public page action");
    }
    if name == "callisto_input" {
        return match args["action"].as_str() {
            Some("enable") => {
                bridge
                    .trusted
                    .enable(
                        bridge,
                        session_id,
                        args["endpoint"]
                            .as_str()
                            .ok_or_else(|| anyhow!("Explicit BiDi endpoint required"))?,
                    )
                    .await
            }
            Some("disable") => {
                bridge.trusted.disable(session_id).await;
                Ok(bridge.trusted.status(session_id))
            }
            Some("status") => Ok(bridge.trusted.status(session_id)),
            _ => bail!("Unsupported input control action"),
        };
    }
    if bridge.trusted.enabled(session_id) {
        if let Some(action) = session_recovery::native_action(name, args) {
            let mut input = args.clone();
            input["action"] = json!(action);
            return bridge.trusted.execute(bridge, session_id, &input).await;
        }
        if name == "callisto_extract" {
            return bridge.trusted.extract(bridge, session_id, args).await;
        }
        if ["callisto_run", "callisto_batch"].contains(&name) {
            return run_trusted(bridge, session_id, name, args).await;
        }
    }
    if [
        "callisto_select",
        "callisto_check",
        "callisto_hover",
        "callisto_drag",
        "callisto_wait_for",
        "callisto_read",
        "callisto_wait",
        "callisto_press",
        "callisto_scroll",
    ]
    .contains(&name)
        || (["callisto_click", "callisto_fill", "callisto_submit"].contains(&name)
            && args.get("ref").is_none())
    {
        let mut input = args.clone();
        let action = name.trim_start_matches("callisto_");
        input["action"] = json!(action);
        if action == "press" {
            input["key"] = json!(keys::dom_chord(args["key"].as_str().unwrap_or_default()));
        }
        if name == "callisto_wait" {
            return bridge
                .call_session(
                    session_id,
                    "run",
                    None,
                    Some(&json!({"steps":[input]}).to_string()),
                )
                .await;
        }
        return bridge
            .call_session(session_id, "page", None, Some(&input.to_string()))
            .await;
    }
    match name {
        "callisto_frames" => bridge.call_session(session_id, "frames", None, None).await,
        "callisto_frame" => {
            let frame = args["frame_id"]
                .as_u64()
                .ok_or_else(|| anyhow!("frame_id required"))?;
            bridge
                .call_session(
                    session_id,
                    "frame",
                    None,
                    Some(&json!({"frame_id":frame}).to_string()),
                )
                .await
        }
        "callisto_handoff" => {
            let message = args.get("message").and_then(Value::as_str);
            let legacy_prompt = args.get("prompt").and_then(Value::as_str);
            if matches!((message, legacy_prompt), (Some(m), Some(p)) if m.trim() != p.trim()) {
                bail!("Invalid or conflicting handoff message and prompt");
            }
            let prompt = message
                .or(legacy_prompt)
                .ok_or_else(|| anyhow!("message required"))?
                .trim();
            let timeout = args
                .get("timeout_ms")
                .and_then(Value::as_u64)
                .unwrap_or(50000);
            if prompt.is_empty() {
                bail!("Invalid handoff prompt");
            }
            bridge
                .call_session(
                    session_id,
                    "handoff",
                    None,
                    Some(&json!({"prompt":prompt,"timeout_ms":timeout}).to_string()),
                )
                .await
        }
        "callisto_capabilities" => {
            let mut result = json!({"schemaVersion":1,"backend":"firefox-extension","mode":"connected","snapshot":"dom","sessionModel":"per-client-tab","input":{"click":"synthetic-dom","keyboard":"synthetic-dom","fill":"synthetic-dom","nativeKeyDefaults":false},"capabilities":{"frames":"same-origin","openShadowRoots":true,"upload":true,"existingTabAdoption":true,"cancellation":true,"handoff":true,"trace":true}});
            let (connected, scoped_reads) = {
                let connection = bridge.connection.lock().await;
                (
                    connection.is_some(),
                    connection.as_ref().is_some_and(|c| c.scoped_reads),
                )
            };
            let extension = if connected {
                bridge
                    .call_session(session_id, "status", None, None)
                    .await?["capabilities"]
                    .clone()
            } else {
                Value::Null
            };
            if let Some(frames) = extension["frames"].as_str() {
                result["capabilities"]["frames"] = json!(frames);
            }
            result["extensionConnected"] = json!(connected);
            result["capabilities"]["scopedReads"] = json!(scoped_reads);
            let trusted = bridge.trusted.enabled(session_id);
            if trusted {
                result["input"] = json!({"click":"webdriver-bidi","keyboard":"webdriver-bidi","fill":"webdriver-bidi","nativeKeyDefaults":true,"status":bridge.trusted.status(session_id)});
            }
            result["capabilities"]["trustedInput"] =
                json!(trusted && extension["trustedBinding"] == true);
            result["capabilities"]["trustedBinding"] = json!(extension["trustedBinding"] == true);
            for feature in [
                "run",
                "extract",
                "snapshotPagination",
                "runFormControls",
                "selectorWait",
                "targetedObservation",
                "networkInspection",
                "backgroundWindow",
                "fullBrowserControl",
                "canonicalActions",
                "focusedSnapshot",
                "scopedDiff",
                "shortRefs",
                "drag",
                "recording",
                "demonstration",
                "namedTabs",
            ] {
                // An older extension may not recognize a newer action even
                // though the compiled MCP facade exposes its schema.
                result["capabilities"][feature] = json!(extension[feature].as_bool() == Some(true));
            }
            result["capabilities"]["browserRuntime"] = json!({"console":trusted,"dialogs":trusted,"viewport":trusted,"fullPageScreenshot":trusted,"screenshotDiff":trusted,"webmcp":"requires page/browser API; use webmcp list"});
            Ok(result)
        }
        "callisto_upload" => {
            use base64::Engine;
            use tokio::io::AsyncReadExt;
            let paths = args["paths"]
                .as_array()
                .ok_or_else(|| anyhow!("paths required"))?;
            let mut remaining = 10 * 1024 * 1024usize;
            let mut files = Vec::new();
            for path in paths {
                let path =
                    std::path::Path::new(path.as_str().ok_or_else(|| anyhow!("Invalid path"))?);
                let file = tokio::fs::File::open(path).await?;
                if !file.metadata().await?.is_file() {
                    bail!("Only regular files can be uploaded");
                }
                let mut bytes = Vec::new();
                file.take((remaining + 1) as u64)
                    .read_to_end(&mut bytes)
                    .await?;
                if bytes.len() > remaining {
                    bail!("Uploads exceed 10 MiB");
                }
                remaining -= bytes.len();
                files.push(json!({"name":path.file_name().and_then(|n|n.to_str()).ok_or_else(||anyhow!("Invalid filename"))?,"data":base64::engine::general_purpose::STANDARD.encode(bytes)}));
            }
            bridge
                .call_session(
                    session_id,
                    "page",
                    None,
                    Some(&json!({"action":"upload","ref":args["ref"],"files":files}).to_string()),
                )
                .await
        }
        "callisto_pair" => Ok(
            json!({"code":format!("127.0.0.1:{}#{}",bridge.port,bridge.token),"instructions":"Pair once in the extension. Future MCP sessions reuse this local relay automatically. Connecting gives agents full access once the person confirms the permissions that the browser asks for. Check callisto_status.fullAccess; browser-protected pages remain restricted."}),
        ),
        "callisto_browser" => {
            if args.to_string().len() > 200_000 {
                bail!("Browser arguments are too large");
            }
            bridge
                .call_session(session_id, "browser", None, Some(&args.to_string()))
                .await
        }
        "callisto_page" => {
            if args.to_string().len() > 200_000 {
                bail!("Page arguments are too large");
            }
            bridge
                .call_session(session_id, "page", None, Some(&args.to_string()))
                .await
        }
        "callisto_network" => {
            if args.to_string().len() > 200_000 {
                bail!("Network arguments are too large");
            }
            let mut arguments = args.clone();
            let output = arguments
                .as_object_mut()
                .and_then(|m| m.remove("output_path"));
            if output.is_some() && !matches!(args["action"].as_str(), Some("export" | "openapi")) {
                bail!("output_path is supported only for HAR/OpenAPI export");
            }
            let result = bridge
                .call_session(session_id, "network", None, Some(&arguments.to_string()))
                .await?;
            if let Some(output) = output {
                let path = std::path::Path::new(
                    output
                        .as_str()
                        .ok_or_else(|| anyhow!("output_path must be a string"))?,
                );
                if !path.is_absolute() {
                    bail!("output_path must be absolute");
                }
                return trace::save_json(path, &result);
            }
            Ok(result)
        }
        "callisto_screenshot" => {
            bridge
                .call_session(
                    session_id,
                    "browser",
                    None,
                    Some(
                        &json!({"action":"screenshot","format":args["format"].as_str().unwrap_or("jpeg")})
                            .to_string(),
                    ),
                )
                .await
        }
        "callisto_find" => {
            let max = args["max_matches"].as_u64().unwrap_or(5);
            let mut result = bridge
                .call_session(
                    session_id,
                    "page",
                    None,
                    Some(&json!({"action":"find","query":args["query"]}).to_string()),
                )
                .await?;
            if let Some(matches) = result.get_mut("matches").and_then(Value::as_array_mut) {
                matches.truncate(max as usize);
            }
            Ok(result)
        }
        "callisto_extract" => {
            if args.to_string().len() > 200_000 {
                bail!("Extract arguments are too large");
            }
            bridge
                .call_session(session_id, "extract", None, Some(&args.to_string()))
                .await
        }
        "callisto_run" | "callisto_batch" => {
            // The add-on's own batch supports few actions in 0.3.1, so a batch is
            // sent as a run that returns a snapshot.
            let batch = name == "callisto_batch";
            let steps = args[if batch { "actions" } else { "steps" }]
                .as_array()
                .ok_or_else(|| anyhow!("steps must be an array"))?;
            let plan = json!({"steps":steps.iter().map(wire_step).collect::<Vec<_>>(),"snapshot":batch || args["snapshot"] == true});
            bridge
                .call_session(session_id, "run", None, Some(&plan.to_string()))
                .await
        }
        "callisto_snapshot" => {
            bridge
                .call_session(session_id, "snapshot", None, Some(&args.to_string()))
                .await
        }
        "callisto_status" => {
            if bridge.connection.lock().await.is_none() {
                Ok(
                    json!({"connected":false,"reconnecting":bridge.reconnecting(),"sharing":false,"active":false}),
                )
            } else {
                let mut result = bridge
                    .call_session(session_id, "status", None, None)
                    .await?;
                result["input"] = bridge.trusted.status(session_id);
                Ok(result)
            }
        }
        "callisto_navigate" => {
            bridge
                .call_session(session_id, "navigate", None, args["url"].as_str())
                .await
        }
        "callisto_click" | "callisto_fill" | "callisto_submit" => {
            let target = args
                .get("ref")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow!("ref is required"))?;
            let digits = target.strip_prefix("ax-").unwrap_or("");
            if digits.is_empty() || digits.len() > 20 || !digits.bytes().all(|c| c.is_ascii_digit())
            {
                bail!("invalid reference");
            }
            let value = if name == "callisto_fill" {
                let value = args
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("value is required"))?;
                if value.chars().count() > 100_000 {
                    bail!("value is too long");
                }
                Some(value)
            } else {
                None
            };
            bridge
                .call_session(
                    session_id,
                    if name == "callisto_fill" {
                        "fill"
                    } else if name == "callisto_submit" {
                        "submit"
                    } else {
                        "click"
                    },
                    Some(target),
                    value,
                )
                .await
        }
        "callisto_close" => {
            if bridge.connection.lock().await.is_none() {
                return Ok(json!({"released":true}));
            }
            bridge.call_session(session_id, "release", None, None).await
        }
        _ => bail!("unknown tool: {name}"),
    }
}
#[tokio::main]
async fn main() -> Result<()> {
    let mode = std::env::args().nth(1);
    if mode.as_deref() == Some("--version") {
        println!("callisto-firefox-tab-mcp {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let root = tab_relay::root()?;
    if mode.as_deref() == Some("--stop-relay") {
        let mut stream = tokio::net::UnixStream::connect(root.join("relay.sock")).await?;
        return tab_relay::stop(&mut stream).await;
    }
    if mode.as_deref() != Some("--relay") {
        return proxy(tokio::io::stdin(), tokio::io::stdout(), &root).await;
    }
    let Some(_lock) = tab_relay::lock(&root)? else {
        return Ok(());
    };
    let (listener, credentials, paired_before) = tab_relay::listener(&root).await?;
    let socket = root.join("relay.sock");
    if socket.exists() {
        std::fs::remove_file(&socket)?;
    }
    let clients = tokio::net::UnixListener::bind(&socket)?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
    let mut bridge = Bridge::new(credentials.token, credentials.port);
    if paired_before {
        bridge.extension_expected_until =
            Some(tokio::time::Instant::now() + Duration::from_secs(32));
    }
    let bridge = Arc::new(bridge);
    let accept_bridge = bridge.clone();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(serve_socket(socket, accept_bridge.clone()));
        }
    });
    let operations = Arc::new(Mutex::new(()));
    while let Ok((client, _)) = clients.accept().await {
        let bridge = bridge.clone();
        let operations = operations.clone();
        let client_id = bridge.next_id.fetch_add(1, Ordering::Relaxed);
        bridge.clients.fetch_add(1, Ordering::SeqCst);
        tokio::spawn(async move {
            let (read, write) = client.into_split();
            let _ = serve_mcp(read, write, bridge.clone(), operations.clone(), client_id).await;
            bridge.clients.fetch_sub(1, Ordering::SeqCst);
            bridge
                .pending
                .lock()
                .await
                .retain(|_, sender| !sender.is_closed());
            let _operation = operations.lock().await;
            bridge.trusted.disable(client_id).await;
            if let Some(recorder) = bridge.traces.lock().await.remove(&client_id) {
                let _ = recorder.stop();
            }
            bridge.observed.lock().await.remove(&client_id);
            bridge.hosts.lock().await.remove(&client_id);
            let _ = bridge
                .call_session(client_id, "release_session", None, None)
                .await;
        });
    }
    Ok(())
}
async fn proxy<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    input: R,
    mut output: W,
    root: &std::path::Path,
) -> Result<()> {
    let catalog = operation_contracts::catalog();
    let mut profile = tool_catalog::Profile::for_client(None)?;
    let mut input = BufReader::new(input).lines();
    let build = tab_relay::build();
    let (stream, mut outdated) = tab_relay::connect(root, build).await?;
    let (read, mut write) = stream.into_split();
    let mut replies = BufReader::new(read).lines();
    let mut pending = HashMap::<String, Value>::new();
    let mut recovery = session_recovery::Policy::default();
    let mut host = None;
    loop {
        let disconnected = tokio::select! {
            line=input.next_line()=>{
                let Some(mut line)=line? else {return Ok(());};
                if let Ok(mut message)=serde_json::from_str::<Value>(&line) {
                    // This interface belongs to the stdio client, not the shared relay.
                    // Different clients can choose compact/full without restarting it.
                    if message["method"] == "initialize" {
                        profile = tool_catalog::Profile::for_client(message["params"]["clientInfo"]["name"].as_str())?;
                        host = Some(json!({"jsonrpc":"2.0","method":"relay/host","params":message["params"]}));
                    }
                    if message.get("id").is_some() {
                        let local = if message["method"] == "tools/list" {
                            Some(json!({"tools":tool_catalog::advertised(&catalog, profile)}))
                        } else if message["method"] == "tools/call" && message["params"]["name"] == "callisto" {
                            match tool_catalog::dispatch(&catalog, &message["params"].get("arguments").cloned().unwrap_or(json!({}))) {
                                Ok(tool_catalog::Dispatch::Help(help)) => Some(text(help)),
                                Ok(tool_catalog::Dispatch::Forward{name,arguments}) => {
                                    message["params"]["name"] = json!(name);
                                    message["params"]["arguments"] = arguments;
                                    line = message.to_string();
                                    None
                                }
                                Err(error) => Some(failure(error)),
                            }
                        } else { None };
                        if let Some(result) = local {
                            let reply=json!({"jsonrpc":"2.0","id":message["id"],"result":result});
                            output.write_all(format!("{reply}\n").as_bytes()).await?;output.flush().await?;continue;
                        }
                    }
                    if let Some(reply)=recovery.request(&message) {output.write_all(format!("{reply}\n").as_bytes()).await?;output.flush().await?;continue;}
                    if let Some(id)=message.get("id").filter(|_| message["method"].is_string()){pending.insert(id.to_string(),message.clone());}
                }
                write.write_all(format!("{line}\n").as_bytes()).await.is_err()
            }
            line=replies.next_line()=>{
                match line {
                    Ok(Some(line))=>{
                        let mut reply=serde_json::from_str::<Value>(&line).unwrap_or(Value::Null);
                        if let Some(id)=reply.get("id"){if let Some(request)=pending.remove(&id.to_string()){
                            if request["method"] == "initialize" && reply["result"].is_object() {
                                let mut instructions = tool_catalog::instructions(profile).to_owned();
                                if outdated { instructions += &outdated_relay(); }
                                reply["result"]["instructions"] = json!(instructions);
                            }
                            recovery.response(&request,&mut reply);
                        }}
                        output.write_all(format!("{reply}\n").as_bytes()).await?;output.flush().await?;false
                    }
                    _=>true,
                }
            }
        };
        if disconnected {
            recovery.disconnected();
            for (_, request) in pending.drain() {
                let reply = json!({"jsonrpc":"2.0","id":request["id"],"error":{"code":-32000,"message":"Browser relay disconnected. The action may have completed; inspect before retrying. It was not replayed."}});
                output.write_all(format!("{reply}\n").as_bytes()).await?;
            }
            output.flush().await?;
            let stream;
            (stream, outdated) = tab_relay::connect(root, build).await?;
            let (read, new_write) = stream.into_split();
            replies = BufReader::new(read).lines();
            write = new_write;
            // A relay that has just started has not seen this client initialize.
            if let Some(host) = &host {
                let _ = write.write_all(format!("{host}\n").as_bytes()).await;
            }
        }
    }
}
fn outdated_relay() -> String {
    let runtime = std::env::current_exe().unwrap_or_default();
    format!(" An older Callisto runtime is still running for other sessions, so recent fixes are missing. If something fails, tell the user to close other Callisto sessions or run: {} --stop-relay. That ends tab sharing in every session.", runtime.display())
}
async fn serve_mcp<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    read: R,
    mut stdout: W,
    bridge: Arc<Bridge>,
    operations: Arc<Mutex<()>>,
    client_id: u64,
) -> Result<()> {
    let mut stdin = BufReader::new(read).lines();
    let mut deferred = VecDeque::new();
    let mut cancelled = HashSet::new();
    let mut questions = HashMap::<String, String>::new();
    loop {
        let line = match deferred.pop_front() {
            Some(line) => line,
            None => match stdin.next_line().await? {
                Some(line) => line,
                None => break,
            },
        };
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message["method"] == "relay/host" {
            let host = Host::from_initialize(&message["params"]);
            bridge.hosts.lock().await.insert(client_id, host);
        }
        let Some(id) = message.get("id").cloned() else {
            continue;
        };
        if message.get("method").is_none() {
            // An answer that came after its question had timed out still counts.
            if let Some(site) = questions.remove(&id.to_string()) {
                let _ = decide(&bridge, client_id, &site, &message).await;
            }
            continue;
        }
        let was_cancelled = cancelled.remove(&id.to_string());
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let params = message.get("params").cloned().unwrap_or(json!({}));
        let result = match method {
            "initialize" => {
                let host = Host::from_initialize(&params);
                bridge.hosts.lock().await.insert(client_id, host);
                json!({"protocolVersion":params.get("protocolVersion").and_then(Value::as_str).unwrap_or("2025-06-18"),"capabilities":{"tools":{}},"serverInfo":{"name":"callisto-firefox-tab-mcp","version":env!("CARGO_PKG_VERSION")}})
            }
            "relay/shutdown" => std::process::exit(0),
            "relay/status" => {
                tab_relay::status(bridge.build, bridge.clients.load(Ordering::SeqCst))
            }
            "ping" => json!({}),
            "tools/list" => json!({"tools":operation_contracts::catalog()}),
            "tools/call" => 'attempt: loop {
                break match if was_cancelled {
                    None
                } else {
                    acquire_operation(
                        &mut stdin,
                        &mut deferred,
                        &mut cancelled,
                        &id,
                        operations.clone(),
                    )
                    .await?
                } {
                    None => failure(anyhow!("Request cancelled before execution")),
                    Some(operation) => {
                        let mut operation = Some(operation);
                        let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                        if ["callisto_handoff", "callisto_demonstrate"].contains(&name) {
                            operation.take();
                        }
                        let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
                        let mut dropped = false;
                        let outcome = {
                            let work = call_tool(&bridge, client_id, name, &arguments);
                            tokio::pin!(work);
                            loop {
                                tokio::select! {
                                    result = &mut work => break result,
                                    incoming = stdin.next_line() => {
                                        match incoming? {
                                            None => {
                                                dropped = true;
                                                break Err(anyhow!("MCP client disconnected; action may have completed"));
                                            }
                                            Some(line) => {
                                                let next = serde_json::from_str::<Value>(&line).unwrap_or(Value::Null);
                                                if next["method"] == "notifications/cancelled" && next["params"]["requestId"] == id {
                                                    dropped = true;
                                                    break Err(anyhow!("Request cancelled; action may have completed. Inspect before retrying."));
                                                }
                                                if next["method"] == "notifications/cancelled" {
                                                    let target = &next["params"]["requestId"];
                                                    if deferred.iter().any(|queued: &String| serde_json::from_str::<Value>(queued).ok().is_some_and(|v| v.get("id") == Some(target))) { cancelled.insert(target.to_string()); }
                                                } else if next.get("id").is_some() { deferred.push_back(line); }
                                            }
                                        }
                                    }
                                }
                            }
                        };
                        let timed_out = outcome
                            .as_ref()
                            .is_err_and(|e| e.chain().any(|cause| cause.is::<TimedOut>()));
                        if dropped || timed_out {
                            // Dropped requests cannot consume late replies. Revoke the page
                            // before allowing another queued command to run.
                            bridge
                                .pending
                                .lock()
                                .await
                                .retain(|_, sender| !sender.is_closed());
                            // A call that timed out has already closed its trace action.
                            if dropped {
                                if let Some(recorder) =
                                    bridge.traces.lock().await.get_mut(&client_id)
                                {
                                    if let Err(error) = recorder.interrupt() {
                                        eprintln!("Trace interruption could not be saved: {error}");
                                    }
                                }
                            }
                            bridge.trusted.cancel(client_id).await;
                            let _ = bridge.call_session(client_id, "release", None, None).await;
                        }
                        match outcome {
                            Ok(result) => text(result),
                            Err(error) => {
                                let asks = bridge
                                    .hosts
                                    .lock()
                                    .await
                                    .get(&client_id)
                                    .is_some_and(|host| host.asks);
                                let site = site_to_approve(&error).filter(|_| asks && !dropped);
                                let Some(site) = site else {
                                    break failure(error);
                                };
                                // Other agents go on while the person decides.
                                drop(operation);
                                let question = json!(format!(
                                    "callisto-question-{}",
                                    bridge.next_id.fetch_add(1, Ordering::Relaxed)
                                ));
                                let request =
                                    site_question(&question, &bridge, client_id, &site).await;
                                stdout.write_all(format!("{request}\n").as_bytes()).await?;
                                stdout.flush().await?;
                                questions.insert(question.to_string(), site.clone());
                                let answer = tokio::time::timeout(
                                    Duration::from_secs(45),
                                    next_answer(
                                        &mut stdin,
                                        &mut deferred,
                                        &mut cancelled,
                                        &id,
                                        &question,
                                    ),
                                )
                                .await;
                                let Ok(answer) = answer else {
                                    break failure(error);
                                };
                                questions.remove(&question.to_string());
                                let Some(answer) = answer? else {
                                    break failure(anyhow!("Request cancelled before execution"));
                                };
                                match decide(&bridge, client_id, &site, &answer).await {
                                    Ok(Some(true)) if nothing_ran(name, &arguments, &error) => continue 'attempt,
                                    Ok(Some(true)) => failure(anyhow!("The person allowed {site}. Earlier steps already ran and were not repeated. Inspect the page and continue from there.")),
                                    Ok(Some(false)) => failure(anyhow!("The person refused agent access to {site}. Continue without it.")),
                                    Ok(None) => failure(error),
                                    Err(error) => failure(error),
                                }
                            }
                        }
                    }
                };
            },
            _ => {
                let reply = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}});
                stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                stdout.flush().await?;
                continue;
            }
        };
        let reply = json!({"jsonrpc":"2.0","id":id,"result":result});
        stdout.write_all(format!("{reply}\n").as_bytes()).await?;
        stdout.flush().await?;
    }
    Ok(())
}

/// The site that the person has to approve before this call can continue.
fn site_to_approve(error: &anyhow::Error) -> Option<String> {
    let message = error.to_string();
    let (_, rest) = message.split_once("approval_needed: \"")?;
    Some(rest.split_once('"')?.0.to_owned())
}
/// Whether the call stopped at the question before it did anything, so that it can run again.
fn nothing_ran(name: &str, arguments: &Value, error: &anyhow::Error) -> bool {
    let message = error.to_string();
    (message.starts_with("approval_needed: ") || message.starts_with("Run stopped at step 1 "))
        && !(name == "callisto_extract" && arguments.get("paginate").is_some())
}
async fn site_question(id: &Value, bridge: &Bridge, client: u64, site: &str) -> Value {
    let host = bridge.hosts.lock().await.get(&client).cloned();
    let name = host.and_then(|host| host.name);
    let message = format!(
        "Allow {} to use {site} in your browser? It can read the site and act on it with your login. This holds until you stop agent access or close the browser.",
        name.as_deref().unwrap_or("this agent")
    );
    json!({"jsonrpc":"2.0","id":id,"method":"elicitation/create","params":{"message":message,"requestedSchema":{"type":"object","properties":{}}}})
}
/// Passes the answer to the browser. A question that was closed without an answer decides nothing.
async fn decide(bridge: &Bridge, client: u64, site: &str, answer: &Value) -> Result<Option<bool>> {
    let allowed = match answer["result"]["action"].as_str() {
        Some("accept") => true,
        Some("decline") => false,
        _ => return Ok(None),
    };
    let decision = json!({"site":site,"allowed":allowed}).to_string();
    bridge
        .call_session(client, "site_decision", None, Some(&decision))
        .await?;
    Ok(Some(allowed))
}
/// Waits for the reply to `question`. Returns nothing if the host cancels the call `id`.
async fn next_answer<R: AsyncRead + Unpin>(
    input: &mut tokio::io::Lines<BufReader<R>>,
    deferred: &mut VecDeque<String>,
    cancelled: &mut HashSet<String>,
    id: &Value,
    question: &Value,
) -> Result<Option<Value>> {
    loop {
        let Some(line) = input.next_line().await? else {
            bail!("MCP client disconnected while a question was open");
        };
        let message = serde_json::from_str::<Value>(&line).unwrap_or(Value::Null);
        if message["method"] == "notifications/cancelled" {
            let target = &message["params"]["requestId"];
            if target == id {
                return Ok(None);
            }
            cancelled.insert(target.to_string());
        } else if message.get("method").is_none() && message.get("id") == Some(question) {
            return Ok(Some(message));
        } else if message.get("id").is_some() {
            deferred.push_back(line);
        }
    }
}

async fn acquire_operation<R: AsyncRead + Unpin>(
    input: &mut tokio::io::Lines<BufReader<R>>,
    deferred: &mut VecDeque<String>,
    cancelled: &mut HashSet<String>,
    id: &Value,
    operations: Arc<Mutex<()>>,
) -> Result<Option<tokio::sync::OwnedMutexGuard<()>>> {
    let wait = operations.lock_owned();
    tokio::pin!(wait);
    loop {
        tokio::select! {
            guard=&mut wait => return Ok(Some(guard)),
            incoming=input.next_line()=>{
                let Some(line)=incoming? else {bail!("MCP client disconnected while queued");};
                let message=serde_json::from_str::<Value>(&line).unwrap_or(Value::Null);
                if message["method"]=="notifications/cancelled" && message["params"]["requestId"]==*id {return Ok(None);}
                if message["method"]=="notifications/cancelled" {
                    let target = &message["params"]["requestId"];
                    if deferred.iter().any(|queued| serde_json::from_str::<Value>(queued).ok().is_some_and(|v| v.get("id") == Some(target))) { cancelled.insert(target.to_string()); }
                } else if message.get("id").is_some(){deferred.push_back(line);}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{client::IntoClientRequest, http::HeaderValue},
    };

    #[tokio::test]
    async fn what_the_published_extension_lacks_is_refused_before_any_browser_action() {
        let (bridge, _) = fixture().await;
        let mut commands = attach(&bridge).await;
        let click = json!({"action":"click","ref":"ax-1"});
        for (tool, arguments) in [
            (
                "run",
                json!({"steps":[click, {"action":"wait_for","selector":"#confirmation","text":"Saved"}]}),
            ),
            (
                "run",
                json!({"steps":[click, {"action":"read","selector":"#confirmation"}]}),
            ),
            (
                "batch",
                json!({"actions":[click, {"action":"drag","ref":"ax-1","target_ref":"ax-2"}]}),
            ),
            (
                "run",
                json!({"steps":[click, {"action":"wait_for","text":"Saving","state":"hidden"}]}),
            ),
            ("read", json!({"query":"Saved"})),
            ("drag", json!({"ref":"ax-1","target_ref":"ax-2"})),
            ("snapshot", json!({"focus":"main"})),
            ("browser", json!({"action":"tab_select","tab_name":"work"})),
            ("recording", json!({"action":"start"})),
            ("demonstrate", json!({"message":"Show me"})),
        ] {
            let error = call_tool(&bridge, 1, &format!("callisto_{tool}"), &arguments)
                .await
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("No browser action dispatched"),
                "{tool}: {error}"
            );
            assert!(commands.try_recv().is_err(), "{tool} reached the browser");
        }
    }

    #[tokio::test]
    async fn plans_use_the_step_form_that_every_extension_understands() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let steps = json!([
            {"action":"click","ref":"ax-1"},
            {"action":"fill","role":"textbox","name":"Name","value":"Ada"},
            {"action":"press","key":"Ctrl+Space"},
            {"action":"extract","selector":".row","fields":{"name":"td"}}
        ]);
        let wire = json!([
            {"action":"click_ref","ref":"ax-1"},
            {"action":"fill_role","role":"textbox","name":"Name","value":"Ada"},
            {"action":"press","key":"Control+ "},
            {"action":"extract","spec":{"selector":".row","fields":{"name":"td"}}}
        ]);
        for (tool, arguments, snapshot) in [
            ("callisto_run", json!({"steps":steps}), false),
            ("callisto_batch", json!({"actions":steps}), true),
        ] {
            let cloned = bridge.clone();
            let task = tokio::spawn(async move { call_tool(&cloned, 1, tool, &arguments).await });
            let request = receive.recv().await.unwrap();
            assert_eq!(request["method"], "run");
            assert_eq!(
                serde_json::from_str::<Value>(request["value"].as_str().unwrap()).unwrap(),
                json!({"steps":wire,"snapshot":snapshot})
            );
            respond(&bridge, &request, json!({"completed":4})).await;
            assert_eq!(task.await.unwrap().unwrap()["completed"], 4);
        }
    }

    #[tokio::test]
    async fn snapshot_rejects_invalid_output_bounds_before_contacting_browser() {
        let (bridge, _) = fixture().await;
        for args in [
            json!({"offset":-1}),
            json!({"offset":10001}),
            json!({"offset":1.5}),
            json!({"max_chars":999}),
            json!({"max_chars":30001}),
            json!({"max_chars":"1000"}),
        ] {
            let error = call_tool(&bridge, 1, "callisto_snapshot", &args)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("args."));
        }
    }

    #[tokio::test]
    async fn capabilities_negotiate_new_features_with_the_loaded_extension() {
        let (bridge, _) = fixture().await;
        let disconnected = call_tool(&bridge, 1, "callisto_capabilities", &json!({}))
            .await
            .unwrap();
        assert_eq!(disconnected["extensionConnected"], false);
        assert_eq!(disconnected["capabilities"]["run"], false);
        let mut receive = attach(&bridge).await;
        for advertised in [
            json!({"trustedInput":false}),
            json!({"run":true,"extract":true,"selectorWait":true,"backgroundWindow":true,"fullBrowserControl":true}),
        ] {
            let cloned = bridge.clone();
            let task = tokio::spawn(async move {
                call_tool(&cloned, 1, "callisto_capabilities", &json!({})).await
            });
            let request = receive.recv().await.unwrap();
            assert_eq!(request["method"], "status");
            respond(&bridge, &request, json!({"capabilities":advertised})).await;
            let result = task.await.unwrap().unwrap();
            assert_eq!(result["extensionConnected"], true);
            for feature in [
                "run",
                "extract",
                "snapshotPagination",
                "runFormControls",
                "selectorWait",
                "targetedObservation",
                "networkInspection",
                "backgroundWindow",
                "fullBrowserControl",
            ] {
                assert_eq!(
                    result["capabilities"][feature],
                    advertised[feature].as_bool() == Some(true)
                );
            }
        }
    }

    #[tokio::test]
    async fn deferred_cancellation_prevents_later_dispatch() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let (mut client, task) = serve(&bridge, Arc::default(), 101);
        client.write_all(b"{\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"callisto_snapshot\",\"arguments\":{}}}\n").await.unwrap();
        let first = receive.recv().await.unwrap();
        client.write_all(b"{\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"callisto_click\",\"arguments\":{\"ref\":\"ax-1\"}}}\n{\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":2}}\n").await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        respond(&bridge, &first, json!({"text":"ok"})).await;
        let mut lines = BufReader::new(client).lines();
        assert!(lines.next_line().await.unwrap().unwrap().contains("ok"));
        assert!(lines
            .next_line()
            .await
            .unwrap()
            .unwrap()
            .contains("Request cancelled before execution"));
        assert!(receive.try_recv().is_err());
        drop(lines);
        task.await.unwrap().unwrap();
    }

    const INITIALIZE: &str = "{\"id\":0,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"claude-code\"},\"capabilities\":{\"elicitation\":{}}}}\n";
    const APPROVAL: &str = "approval_needed: \"bank.test\". The person decides about each site.";
    async fn refuse(bridge: &Bridge, request: &Value, reason: &str) {
        let id = request["id"].as_u64().unwrap();
        let reply = bridge.pending.lock().await.remove(&id).unwrap();
        reply.send(Err(reason.to_owned())).unwrap();
    }
    type Agent = tokio::io::Lines<BufReader<tokio::io::DuplexStream>>;
    async fn reply(agent: &mut Agent) -> Value {
        serde_json::from_str(&agent.next_line().await.unwrap().unwrap()).unwrap()
    }
    async fn say(agent: &mut Agent, message: Value) {
        let line = format!("{message}\n");
        agent
            .get_mut()
            .get_mut()
            .write_all(line.as_bytes())
            .await
            .unwrap();
    }
    fn call(id: u64, name: &str, arguments: Value) -> Value {
        json!({"id":id,"method":"tools/call","params":{"name":name,"arguments":arguments}})
    }
    /// An agent whose call `id` 1 needs the person, up to the question in its chat.
    async fn asked(
        bridge: &Arc<Bridge>,
        receive: &mut mpsc::UnboundedReceiver<Value>,
        call: Value,
        reason: &str,
    ) -> (Agent, Value) {
        let (client, _task) = serve(bridge, Arc::default(), 101);
        let mut agent = BufReader::new(client).lines();
        agent
            .get_mut()
            .get_mut()
            .write_all(INITIALIZE.as_bytes())
            .await
            .unwrap();
        reply(&mut agent).await;
        say(&mut agent, call).await;
        let command = receive.recv().await.unwrap();
        assert_eq!(command["client"], "claude-code");
        refuse(bridge, &command, reason).await;
        let question = reply(&mut agent).await;
        assert_eq!(question["method"], "elicitation/create");
        let text = question["params"]["message"].as_str().unwrap();
        assert!(text.starts_with("Allow claude-code to use bank.test "));
        (agent, question["id"].clone())
    }
    async fn decision(bridge: &Bridge, receive: &mut mpsc::UnboundedReceiver<Value>) -> Value {
        let command = receive.recv().await.unwrap();
        assert_eq!(command["method"], "site_decision");
        respond(bridge, &command, json!({})).await;
        serde_json::from_str(command["value"].as_str().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn a_call_continues_after_the_person_allows_the_site() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let snapshot = call(1, "callisto_snapshot", json!({}));
        let (mut agent, question) = asked(&bridge, &mut receive, snapshot, APPROVAL).await;
        say(
            &mut agent,
            json!({"id":question,"result":{"action":"accept","content":{}}}),
        )
        .await;
        assert_eq!(
            decision(&bridge, &mut receive).await,
            json!({"site":"bank.test","allowed":true})
        );
        let again = receive.recv().await.unwrap();
        assert_eq!(again["method"], "snapshot");
        respond(&bridge, &again, json!({"text":"balance"})).await;
        let answer = reply(&mut agent).await;
        assert_eq!(answer["id"], 1);
        assert!(answer.to_string().contains("balance"));
    }

    #[tokio::test]
    async fn steps_that_ran_before_the_question_are_not_repeated() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let steps = json!({"steps":[{"action":"click","ref":"ax-1"},{"action":"navigate","url":"https://bank.test/"}]});
        let reason = format!(
            "Run stopped at step 2 (navigate); earlier steps may have completed: {APPROVAL}"
        );
        let run = call(1, "callisto_run", steps);
        let (mut agent, question) = asked(&bridge, &mut receive, run, &reason).await;
        say(
            &mut agent,
            json!({"id":question,"result":{"action":"accept"}}),
        )
        .await;
        decision(&bridge, &mut receive).await;
        let answer = reply(&mut agent).await.to_string();
        assert!(answer.contains("Earlier steps already ran"), "{answer}");
        assert!(receive.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_refusal_or_a_closed_question_ends_the_call() {
        for (action, expected) in [
            ("decline", "The person refused agent access to bank.test"),
            ("cancel", "approval_needed"),
        ] {
            let (bridge, _) = fixture().await;
            let mut receive = attach(&bridge).await;
            let snapshot = call(1, "callisto_snapshot", json!({}));
            let (mut agent, question) = asked(&bridge, &mut receive, snapshot, APPROVAL).await;
            say(
                &mut agent,
                json!({"id":question,"result":{"action":action}}),
            )
            .await;
            if action == "decline" {
                assert_eq!(decision(&bridge, &mut receive).await["allowed"], false);
            }
            let answer = reply(&mut agent).await;
            assert_eq!(answer["result"]["isError"], true);
            assert!(answer.to_string().contains(expected), "{answer}");
            assert!(receive.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn a_host_that_cannot_ask_gets_the_reason_at_once() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let (client, _task) = serve(&bridge, Arc::default(), 101);
        let mut agent = BufReader::new(client).lines();
        say(&mut agent, call(1, "callisto_snapshot", json!({}))).await;
        let command = receive.recv().await.unwrap();
        refuse(&bridge, &command, APPROVAL).await;
        let answer = reply(&mut agent).await;
        assert_eq!(answer["id"], 1);
        assert!(answer.to_string().contains("approval_needed"));
    }

    #[tokio::test]
    async fn other_requests_and_a_cancellation_are_kept_while_the_question_is_open() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let snapshot = call(1, "callisto_snapshot", json!({}));
        let (mut agent, _) = asked(&bridge, &mut receive, snapshot, APPROVAL).await;
        say(&mut agent, json!({"id":2,"method":"ping"})).await;
        say(
            &mut agent,
            json!({"method":"notifications/cancelled","params":{"requestId":1}}),
        )
        .await;
        let cancelled = reply(&mut agent).await;
        assert_eq!(cancelled["id"], 1);
        assert!(cancelled.to_string().contains("Request cancelled"));
        assert_eq!(reply(&mut agent).await["id"], 2);
        assert!(receive.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn an_answer_that_comes_late_still_counts() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let snapshot = call(1, "callisto_snapshot", json!({}));
        let (mut agent, question) = asked(&bridge, &mut receive, snapshot, APPROVAL).await;
        // Nobody answers for 45 seconds.
        let answer = reply(&mut agent).await;
        assert!(answer.to_string().contains("approval_needed"));
        say(
            &mut agent,
            json!({"id":question,"result":{"action":"accept"}}),
        )
        .await;
        assert_eq!(decision(&bridge, &mut receive).await["allowed"], true);
    }

    #[tokio::test(start_paused = true)]
    async fn timed_out_extraction_revokes_before_returning() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let (mut client, task) = serve(&bridge, Arc::default(), 101);
        client.write_all(b"{\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"callisto_extract\",\"arguments\":{\"selector\":\".row\",\"fields\":{\"name\":{}}}}}\n").await.unwrap();
        let extract = receive.recv().await.unwrap();
        assert_eq!(extract["method"], "extract");
        tokio::time::advance(Duration::from_secs(41)).await;
        let release = receive.recv().await.unwrap();
        assert_eq!(release["method"], "release");
        assert_eq!(release["session"], 101);
        respond(&bridge, &release, json!({"released":true})).await;
        let mut client = BufReader::new(client).lines();
        let response = client.next_line().await.unwrap().unwrap();
        assert!(response.contains("Request timed out"));
        assert!(bridge.pending.lock().await.is_empty());
        drop(client);
        task.await.unwrap().unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn timeout_inside_a_trusted_run_is_still_recognized() {
        let (bridge, _) = fixture().await;
        let _receive = attach(&bridge).await;
        let plan = json!({"steps":[{"action":"scroll","to":"bottom"}]});
        let error = run_trusted(&bridge, 1, "callisto_run", &plan)
            .await
            .unwrap_err();
        assert!(error.to_string().starts_with("Run stopped at step 1"));
        assert!(error.to_string().contains("timed out waiting for the tab"));
        assert!(error.chain().any(|cause| cause.is::<TimedOut>()));
    }

    #[tokio::test(start_paused = true)]
    async fn timed_out_call_leaves_no_capture_error_in_the_trace() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("trace");
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let (client, task) = serve(&bridge, Arc::default(), 101);
        let (read, mut write) = tokio::io::split(client);
        let mut replies = BufReader::new(read).lines();
        let call = |name: &str, arguments: Value| {
            let request =
                json!({"id":1,"method":"tools/call","params":{"name":name,"arguments":arguments}});
            format!("{request}\n")
        };
        let start = json!({"action":"start","directory":directory,"screenshots":true});
        write
            .write_all(call("callisto_trace", start).as_bytes())
            .await
            .unwrap();
        replies.next_line().await.unwrap().unwrap();
        write
            .write_all(call("callisto_browser", json!({"action":"tabs_list"})).as_bytes())
            .await
            .unwrap();
        assert_eq!(receive.recv().await.unwrap()["method"], "browser");
        let release = receive.recv().await.unwrap();
        assert_eq!(release["method"], "release");
        respond(&bridge, &release, json!({"released":true})).await;
        let reply = replies.next_line().await.unwrap().unwrap();
        assert!(reply.contains("Request timed out"));
        write
            .write_all(call("callisto_trace", json!({"action":"stop"})).as_bytes())
            .await
            .unwrap();
        let export = receive.recv().await.unwrap();
        respond(&bridge, &export, json!({})).await;
        replies.next_line().await.unwrap().unwrap();
        let manifest: Value =
            serde_json::from_slice(&std::fs::read(directory.join("manifest.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["failed_actions"], 1);
        assert_eq!(manifest["capture_errors"], 0);
        assert_eq!(manifest["complete"], true);
        drop((replies, write));
        task.await.unwrap().unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn first_call_waits_for_a_paired_extension_to_reconnect() {
        let mut bridge = Bridge::new("a".repeat(64), 0);
        let started = tokio::time::Instant::now();
        bridge.extension_expected_until = Some(started + Duration::from_secs(32));
        let bridge = Arc::new(bridge);
        let cloned = bridge.clone();
        let call =
            tokio::spawn(
                async move { call_tool(&cloned, 1, "callisto_snapshot", &json!({})).await },
            );
        tokio::time::sleep(Duration::from_secs(29)).await;
        let mut receive = attach(&bridge).await;
        let request = receive.recv().await.unwrap();
        respond(&bridge, &request, json!({"text":"ok"})).await;
        assert_eq!(call.await.unwrap().unwrap()["text"], "ok");

        *bridge.connection.lock().await = None;
        let status = call_tool(&bridge, 1, "callisto_status", &json!({})).await;
        let status = status.unwrap();
        assert_eq!(status["connected"], false);
        assert_eq!(status["reconnecting"], true);
        assert!(started.elapsed() < Duration::from_secs(33));
        let none = json!({});
        let call = || call_tool(&bridge, 1, "callisto_snapshot", &none);
        let error = call().await.unwrap_err().to_string();
        assert!(error.contains("still reconnecting"), "{error}");
        tokio::time::sleep(Duration::from_secs(60)).await;
        let error = call().await.unwrap_err().to_string();
        assert!(error.contains("not connected"), "{error}");
    }

    #[tokio::test(start_paused = true)]
    async fn an_action_returns_what_it_changed() {
        let bridge = Arc::new(Bridge::new("a".repeat(64), 0));
        let mut receive = attach(&bridge).await;
        bridge
            .connection
            .lock()
            .await
            .as_mut()
            .unwrap()
            .scoped_reads = true;
        let cloned = bridge.clone();
        let base = Arc::new(std::sync::Mutex::new(json!("doc:1")));
        let known = base.clone();
        tokio::spawn(async move {
            while let Some(request) = receive.recv().await {
                let args: Value =
                    serde_json::from_str(request["value"].as_str().unwrap_or("{}")).unwrap();
                let known = known.lock().unwrap().clone();
                let result = match (request["method"].as_str().unwrap(), &args["action"]) {
                    ("click", _) => json!({"completed":true,"feedback":{"needs_observation":true}}),
                    ("page", action) if action == "feedback" => {
                        json!({"document_revision":"doc","dom_version":3})
                    }
                    ("snapshot", _) if args["selector"] == "#gone" => {
                        json!({"text":"","base_revision":known})
                    }
                    ("snapshot", _) if args["diff"] == true => {
                        json!({"text":"+ text \"Saved\"","base_revision":known})
                    }
                    ("snapshot", _) => {
                        json!({"url":"u","title":"t","text":"whole page","truncated":true,"next_offset":9,"revision":"doc:2"})
                    }
                    _ => panic!("{request}"),
                };
                respond(&cloned, &request, result).await;
            }
        });
        let click = json!({"ref":"ax-1"});
        let call = || call_tool(&bridge, 1, "callisto_click", &click);
        let result = call().await.unwrap();
        assert_eq!(result["page"], json!({"changes":"+ text \"Saved\""}));
        assert_eq!(result["feedback"], json!({}));
        let scoped = json!({"selector":"#gone","query":"x"});
        call_tool(&bridge, 1, "callisto_snapshot", &scoped)
            .await
            .unwrap();
        assert_eq!(
            call().await.unwrap()["page"],
            json!({"changes":"none in the region of your last snapshot"})
        );
        call_tool(&bridge, 1, "callisto_snapshot", &json!({"query":"x"}))
            .await
            .unwrap();
        assert_eq!(
            call().await.unwrap()["page"],
            json!({"changes":"+ text \"Saved\""})
        );
        *base.lock().unwrap() = Value::Null;
        assert_eq!(
            call().await.unwrap()["page"],
            json!({"url":"u","title":"t","text":"whole page","next_offset":9,"revision":"doc:2"})
        );
    }

    #[test]
    fn runs_that_end_with_an_answer_do_not_repeat_the_page() {
        let run = |last: &str| json!({"steps":[{"action":"click"},{"action":last}]});
        assert!(reports_page("callisto_run", &run("submit")));
        for last in ["read", "extract", "wait_for"] {
            assert!(!reports_page("callisto_run", &run(last)));
        }
        let mut quiet = run("submit");
        quiet["snapshot"] = json!(false);
        assert!(!reports_page("callisto_run", &quiet));
        assert!(!reports_page("callisto_snapshot", &json!({})));
    }

    #[tokio::test]
    async fn a_command_during_pairing_is_sent_again() {
        let bridge = Arc::new(Bridge::new("a".repeat(64), 0));
        let mut receive = attach(&bridge).await;
        let cloned = bridge.clone();
        let call =
            tokio::spawn(async move { call_tool(&cloned, 1, "callisto_status", &json!({})).await });
        let request = receive.recv().await.unwrap();
        let waiter = bridge
            .pending
            .lock()
            .await
            .remove(&request["id"].as_u64().unwrap());
        let _ = waiter
            .unwrap()
            .send(Err("Browser connection was revoked.".into()));
        let request = receive.recv().await.unwrap();
        respond(&bridge, &request, json!({"sharing":false})).await;
        assert_eq!(call.await.unwrap().unwrap()["sharing"], false);
    }

    #[test]
    fn half_an_emoji_does_not_lose_the_reply() {
        let parse = |text: &str| parse_reply(&format!(r#"{{"id":1,"result":"{text}"}}"#));
        for (text, expected) in [
            (r"cut \ud83d", "cut \u{fffd}"),
            (r"\ude00 cut", "\u{fffd} cut"),
            (r"\ud83d\ud83d\ude00", "\u{fffd}\u{1f600}"),
            (r"\\ud83d \n é \ud83d", "\\ud83d \n é \u{fffd}"),
        ] {
            assert_eq!(parse(text).unwrap()["result"], expected, "{text}");
        }
        assert!(parse_reply("{\"id\":1").is_none());
        assert!(parse_reply("\\").is_none());
    }

    #[tokio::test]
    async fn extension_screenshot_uses_the_requested_format() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        for (arguments, format) in [(json!({}), "jpeg"), (json!({"format":"png"}), "png")] {
            let cloned = bridge.clone();
            let task = tokio::spawn(async move {
                call_tool(&cloned, 1, "callisto_screenshot", &arguments).await
            });
            let request = receive.recv().await.unwrap();
            let sent: Value = serde_json::from_str(request["value"].as_str().unwrap()).unwrap();
            assert_eq!(sent, json!({"action":"screenshot","format":format}));
            respond(&bridge, &request, json!({})).await;
            task.await.unwrap().unwrap();
        }
    }

    #[tokio::test]
    async fn handoff_rejects_conflicting_aliases_before_contacting_browser() {
        let (bridge, _) = fixture().await;
        let error = call_tool(
            &bridge,
            1,
            "callisto_handoff",
            &json!({"message":"one","prompt":"two"}),
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("conflicting"));
    }

    #[tokio::test]
    async fn human_handoff_does_not_block_another_clients_status() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let operations = Arc::new(Mutex::new(()));
        let (mut first, a) = serve(&bridge, operations.clone(), 101);
        first.write_all(b"{\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"callisto_handoff\",\"arguments\":{\"message\":\"Confirm fixture\"}}}\n").await.unwrap();
        let handoff = receive.recv().await.unwrap();
        assert_eq!(handoff["session"], 101);
        assert_eq!(handoff["method"], "handoff");
        let (mut second, b) = serve(&bridge, operations, 202);
        second.write_all(b"{\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"callisto_status\",\"arguments\":{}}}\n").await.unwrap();
        let status = tokio::time::timeout(Duration::from_secs(1), receive.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status["session"], 202);
        assert_eq!(status["method"], "status");
        respond(&bridge, &status, json!({"connected":true})).await;
        let mut second = BufReader::new(second).lines();
        assert!(second
            .next_line()
            .await
            .unwrap()
            .unwrap()
            .contains("connected"));
        first
            .write_all(b"{\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":1}}\n")
            .await
            .unwrap();
        let release = receive.recv().await.unwrap();
        assert_eq!(release["session"], 101);
        assert_eq!(release["method"], "release");
        respond(&bridge, &release, json!({"released":true})).await;
        let mut first = BufReader::new(first).lines();
        assert!(first
            .next_line()
            .await
            .unwrap()
            .unwrap()
            .contains("Request cancelled"));
        drop(first);
        drop(second);
        a.await.unwrap().unwrap();
        b.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn queued_request_can_cancel_without_waiting_for_browser_lock() {
        let operations = Arc::new(Mutex::new(()));
        let _held = operations.lock().await;
        let (mut client, server) = tokio::io::duplex(1024);
        client
            .write_all(b"{\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":42}}\n")
            .await
            .unwrap();
        let mut input = BufReader::new(server).lines();
        let mut deferred = VecDeque::new();
        let mut cancelled = HashSet::new();
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            acquire_operation(
                &mut input,
                &mut deferred,
                &mut cancelled,
                &json!(42),
                operations.clone(),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(result.is_none());
    }

    #[tokio::test]
    async fn public_page_cannot_call_internal_input_or_replay_actions() {
        let (bridge, _) = fixture().await;
        for action in ["api_replay", "click_next", "input_prepare", "fill", "press"] {
            let error = call_tool(&bridge, 1, "callisto_page", &json!({"action":action}))
                .await
                .unwrap_err();
            assert!(error.to_string().contains("args.action"));
        }
    }

    #[tokio::test]
    async fn cancellation_revokes_before_returning_and_cleans_pending() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let (mut client, task) = serve(&bridge, Arc::default(), 9);
        client.write_all(b"{\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"callisto_snapshot\",\"arguments\":{}}}\n").await.unwrap();
        assert_eq!(receive.recv().await.unwrap()["method"], "snapshot");
        client
            .write_all(b"{\"method\":\"notifications/cancelled\",\"params\":{\"requestId\":1}}\n")
            .await
            .unwrap();
        let revoke = tokio::time::timeout(Duration::from_secs(1), receive.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(revoke["method"], "release");
        respond(&bridge, &revoke, json!({"released":true})).await;
        let mut lines = BufReader::new(client).lines();
        let response = lines.next_line().await.unwrap().unwrap();
        assert!(response.contains("Request cancelled"));
        assert!(bridge.pending.lock().await.is_empty());
        drop(lines);
        task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn client_release_is_scoped_to_its_session_on_the_wire() {
        let (bridge, _) = fixture().await;
        let mut receive = attach(&bridge).await;
        let (mut client, task) = serve(&bridge, Arc::default(), 8);
        client.write_all(b"{\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"callisto_close\",\"arguments\":{}}}\n").await.unwrap();
        let command = receive.recv().await.unwrap();
        assert_eq!(command["session"], 8);
        assert_eq!(command["method"], "release");
        respond(&bridge, &command, json!({"released":true})).await;
        let mut lines = BufReader::new(client).lines();
        assert!(lines
            .next_line()
            .await
            .unwrap()
            .unwrap()
            .contains("released"));
        drop(lines);
        task.await.unwrap().unwrap();
    }

    async fn fixture() -> (Arc<Bridge>, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let bridge = Arc::new(Bridge::new("a".repeat(64), port));
        let shared = bridge.clone();
        tokio::spawn(async move {
            if let Ok((socket, _)) = listener.accept().await {
                serve_socket(socket, shared).await;
            }
        });
        (bridge, format!("ws://127.0.0.1:{port}"))
    }
    async fn attach(bridge: &Bridge) -> mpsc::UnboundedReceiver<Value> {
        let (sender, receive) = mpsc::unbounded_channel();
        *bridge.connection.lock().await = Some(ExtensionConnection {
            sender,
            scoped_reads: false,
        });
        receive
    }
    async fn respond(bridge: &Bridge, request: &Value, result: Value) {
        bridge
            .pending
            .lock()
            .await
            .remove(&request["id"].as_u64().unwrap())
            .unwrap()
            .send(Ok(result))
            .unwrap();
    }
    fn serve(
        bridge: &Arc<Bridge>,
        operations: Arc<Mutex<()>>,
        client_id: u64,
    ) -> (tokio::io::DuplexStream, tokio::task::JoinHandle<Result<()>>) {
        let (client, server) = tokio::io::duplex(8192);
        let (read, write) = tokio::io::split(server);
        let task = serve_mcp(read, write, bridge.clone(), operations, client_id);
        (client, tokio::spawn(task))
    }
    fn request(url: &str, origin: &str) -> tokio_tungstenite::tungstenite::http::Request<()> {
        let mut request = url.into_client_request().unwrap();
        request
            .headers_mut()
            .insert("origin", HeaderValue::from_str(origin).unwrap());
        request
    }
    #[tokio::test]
    async fn rejects_web_page_origins() {
        let (_bridge, url) = fixture().await;
        assert!(connect_async(request(&url, "https://example.com"))
            .await
            .is_err());
    }
    #[tokio::test]
    async fn rejects_an_incorrect_pairing_code() {
        let (bridge, url) = fixture().await;
        let (mut socket, _) = connect_async(request(&url, "moz-extension://test-id"))
            .await
            .unwrap();
        socket
            .send(Message::Text(
                json!({"type":"pair","protocol":2,"token":"wrong"})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await
            .unwrap();
        assert!(!matches!(reply, Some(Ok(Message::Text(_)))));
        assert!(bridge.connection.lock().await.is_none());
    }
    #[tokio::test]
    async fn paired_extension_receives_and_answers_scoped_commands() {
        let (bridge, url) = fixture().await;
        let (mut socket, _) = connect_async(request(&url, "moz-extension://test-id"))
            .await
            .unwrap();
        socket
            .send(Message::Text(
                json!({"type":"pair","protocol":2,"token":"a".repeat(64)})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let Some(Ok(Message::Text(ack))) = socket.next().await else {
            panic!("missing pairing acknowledgement")
        };
        assert_eq!(
            serde_json::from_str::<Value>(&ack).unwrap()["type"],
            "paired"
        );
        let responder = tokio::spawn(async move {
            let Some(Ok(Message::Text(text))) = socket.next().await else {
                panic!("missing command")
            };
            let req: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(req["method"], "fill");
            assert_eq!(req["ref"], "ax-123");
            assert_eq!(req["value"], "hello");
            socket
                .send(Message::Text(
                    json!({"id":req["id"],"result":{"completed":true}})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
        });
        let result = bridge
            .call_session(0, "fill", Some("ax-123"), Some("hello"))
            .await
            .unwrap();
        assert_eq!(result["completed"], true);
        responder.await.unwrap();
    }
}
