//! kanso-native-helper: one JSON request on stdin, one JSON response
//! on stdout, then exit — except `lockHold`, which stays alive
//! holding the single-writer lock until stdin EOF or a `.release`
//! inbox sibling. The daemon owns claim/admission/journal/ACK; this helper
//! only observes and, for sendIfLoaded, submits into an
//! already-loaded Codex thread. No Relaycast, telemetry or plugins.

mod app_server;
mod base64;
mod json;
mod primitives;
mod proxy_io;
mod rollout;
mod sha256;
mod windows;
mod windows_anchor;
mod windows_inspect;
mod windows_lock;
mod ws;

use std::io::{BufRead, BufReader, Write};

use app_server::{AppServer, SendRefusal};
use json::Json;

const UPSTREAM_REPOSITORY: &str = "AgentWorkforce/relay";
const UPSTREAM_REVISION: &str = "6c500d5f3b5f1407c476ad84a647087d1840c73a";

fn main() {
    let stdin = std::io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    // Read until one complete JSON request parses. One-shot callers
    // send a single line (or close stdin); lockHold sends one line
    // and keeps stdin open as its release channel, so reading to
    // EOF here would deadlock the lock protocol.
    let mut input = String::new();
    let request = loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break json::parse(input.trim()).ok(),
            Ok(_) => {
                input.push_str(&line);
                if let Ok(value) = json::parse(input.trim()) {
                    break Some(value);
                }
            }
            Err(_) => break None,
        }
    };
    let request = match request {
        Some(value) => value,
        None => {
            respond(error("invalid_request", true));
            return;
        }
    };
    if request.get("op").and_then(Json::as_str) == Some("lockHold") {
        let (Ok(path), Ok(ready_path)) =
            (field(&request, "path"), field(&request, "readyPath"))
        else {
            respond(error("invalid_request", true));
            return;
        };
        let (path, ready_path) = (path.to_string(), ready_path.to_string());
        // StdinLock is not Send, so the holder's EOF watcher
        // thread cannot own `reader`. The parent sends nothing
        // after the lockHold line (mutations/release use the
        // file inbox), so dropping the lock and re-reading stdin
        // through a fresh handle loses no protocol bytes; EOF
        // still arrives when the parent dies.
        drop(reader);
        let mut stdout = std::io::stdout().lock();
        let code = windows_lock::lock_hold(
            &path,
            &ready_path,
            BufReader::new(std::io::stdin()),
            &mut stdout,
        );
        let _ = stdout.flush();
        std::process::exit(code);
    }
    respond(dispatch(&request));
}

fn respond(value: Json) {
    println!("{}", value.to_string_compact());
}

pub(crate) fn ok(result: Json) -> Json {
    Json::obj(vec![("ok", Json::Bool(true)), ("result", result)])
}

pub(crate) fn error(code: &str, proven_not_submitted: bool) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::string(code)),
        ("provenNotSubmitted", Json::Bool(proven_not_submitted)),
    ])
}

pub(crate) fn field<'a>(request: &'a Json, name: &str) -> Result<&'a str, Json> {
    request
        .get(name)
        .and_then(Json::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| error("invalid_request", true))
}

fn connect(request: &Json) -> Result<AppServer, Json> {
    let home = field(request, "codexHome")?;
    let cwd = field(request, "workspaceCwd")?;
    let bin = request
        .get("codexBin")
        .and_then(Json::as_str)
        .unwrap_or("codex");
    AppServer::connect(bin, home, cwd)
        .map_err(|_| error("native_unavailable", true))
}

fn dispatch(request: &Json) -> Json {
    let op = match field(request, "op") {
        Ok(op) => op,
        Err(e) => return e,
    };
    match op {
        "describe" => ok(Json::obj(vec![
            ("repository", Json::string(UPSTREAM_REPOSITORY)),
            ("revision", Json::string(UPSTREAM_REVISION)),
            ("features", Json::string("default-features=false")),
            // Reference pin only: no upstream crate is linked.
            ("nativeLinked", Json::Bool(false)),
            ("relaycast", Json::Bool(false)),
            ("helper", Json::string("kanso-native-helper")),
            ("sessionMode", Json::string("existing-proxy")),
            // Handle-based inspection is implemented; it is only
            // available in the Windows build (else native_unavailable).
            ("inspection", Json::string("handle")),
            ("inspectionAvailable", Json::Bool(cfg!(windows))),
            (
                "ops",
                Json::Arr(
                    primitives::OPS
                        .iter()
                        .map(|op| Json::string(op))
                        .collect(),
                ),
            ),
            ("platform", Json::string(std::env::consts::OS)),
        ])),
        "loadedThreads" => match connect(request) {
            Ok(mut server) => match server.loaded_threads() {
                Ok(ids) => ok(Json::obj(vec![(
                    "threadIds",
                    Json::Arr(ids.iter().map(|id| Json::string(id)).collect()),
                )])),
                Err(_) => error("native_unavailable", true),
            },
            Err(e) => e,
        },
        "readThread" => {
            let thread_id = match field(request, "threadId") {
                Ok(v) => v.to_string(),
                Err(e) => return e,
            };
            match connect(request) {
                Ok(mut server) => match server.read_thread(&thread_id) {
                    Ok(result) => ok(result),
                    Err(_) => error("thread_not_loaded", true),
                },
                Err(e) => e,
            }
        }
        "sendIfLoaded" => {
            let thread_id = match field(request, "threadId") {
                Ok(v) => v.to_string(),
                Err(e) => return e,
            };
            let text = match field(request, "text") {
                Ok(v) => v.to_string(),
                Err(e) => return e,
            };
            if request.get("hide").and_then(Json::as_str) != Some("Never") {
                return error("policy_mismatch", true);
            }
            match connect(request) {
                Ok(mut server) => match server.send_if_loaded(&thread_id, &text) {
                    Ok(result) => ok(result),
                    Err(SendRefusal::NotLoaded) => error("thread_not_loaded", true),
                    Err(SendRefusal::Ambiguous(_)) => error("submit_ambiguous", false),
                },
                Err(e) => e,
            }
        }
        "rolloutState" => {
            let path = match field(request, "rolloutPath") {
                Ok(v) => v,
                Err(e) => return e,
            };
            match std::fs::read_to_string(path) {
                Ok(text) => {
                    let state = rollout::rollout_state(&text);
                    ok(Json::obj(vec![
                        ("known", Json::Bool(state.known)),
                        ("idle", Json::Bool(state.idle)),
                        ("hiddenWaiting", Json::Bool(state.hidden_waiting)),
                        ("approvalPending", Json::Bool(state.approval_pending)),
                        ("tornTail", Json::Bool(state.torn_tail)),
                        ("lastEvent", Json::string(&state.last_event)),
                        ("sessionId", Json::string(&state.session_id)),
                        ("offset", Json::Num(state.offset as f64)),
                        ("sequence", Json::Num(state.sequence as f64)),
                        ("tailHash", Json::string(&state.tail_hash)),
                        ("eventComplete", Json::Bool(state.event_complete)),
                    ]))
                }
                Err(_) => error("rollout_unreadable", true),
            }
        }
        "observeReceipt" => {
            let path = match field(request, "rolloutPath") {
                Ok(v) => v.to_string(),
                Err(e) => return e,
            };
            let trailer = match (
                field(request, "commandId"),
                field(request, "correlationId"),
                field(request, "payloadDigest"),
                field(request, "threadId"),
                field(request, "homeIdentity"),
            ) {
                (Ok(c), Ok(r), Ok(d), Ok(t), Ok(h)) => {
                    rollout::binding_trailer(c, r, d, t, h)
                }
                _ => return error("invalid_request", false),
            };
            let num = |name: &str| match request.get(name) {
                Some(Json::Num(n)) if *n >= 0.0 => Some(*n as usize),
                _ => None,
            };
            let (Some(after_offset), Some(before_sequence)) =
                (num("afterOffset"), num("beforeSequence"))
            else {
                return error("invalid_request", false);
            };
            let before_tail_hash = match field(request, "beforeTailHash") {
                Ok(v) => v.to_string(),
                Err(_) => return error("invalid_request", false),
            };
            match std::fs::read_to_string(&path) {
                Ok(text) => match rollout::observe_receipt(
                    &text,
                    after_offset,
                    before_sequence,
                    &before_tail_hash,
                    &trailer,
                ) {
                    Ok(receipt) => ok(Json::obj(vec![
                        ("sessionId", Json::string(&receipt.session_id)),
                        ("payloadText", Json::string(&receipt.payload_text)),
                        (
                            "chain",
                            Json::Arr(
                                receipt
                                    .chain
                                    .iter()
                                    .map(|entry| {
                                        Json::obj(vec![
                                            ("eventId", Json::string(&entry.event_id)),
                                            ("sequence", Json::Num(entry.sequence as f64)),
                                            ("startOffset", Json::Num(entry.start_offset as f64)),
                                            ("endOffset", Json::Num(entry.end_offset as f64)),
                                            ("prevHash", Json::string(&entry.prev_hash)),
                                            ("eventHash", Json::string(&entry.event_hash)),
                                            ("eventComplete", Json::Bool(true)),
                                        ])
                                    })
                                    .collect(),
                            ),
                        ),
                    ])),
                    Err(rollout::ReceiptError::Missing) => {
                        error("receipt_missing", false)
                    }
                    Err(rollout::ReceiptError::Unreadable) => {
                        error("receipt_unreadable", false)
                    }
                    Err(rollout::ReceiptError::Mismatch) => {
                        error("receipt_mismatch", false)
                    }
                },
                Err(_) => error("receipt_unreadable", false),
            }
        }
        _ => primitives::dispatch(request, op)
            .unwrap_or_else(|| error("invalid_request", true)),
    }
}
