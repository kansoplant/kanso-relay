//! kanso-native-helper: one JSON request on stdin, one JSON
//! response on stdout, then exit — except `lockHold`, which
//! stays alive holding the single-writer lock until stdin EOF
//! or a `.release` inbox sibling. The daemon owns claim/
//! admission/journal/ACK; this helper is a thin facade: Codex
//! seam ops dispatch through `upstream` (direct agent-relay-node
//! reuse, ADR-0047), rollout trailer/hash-chain and Windows
//! durability stay KANSO-owned. No Relaycast client is
//! instantiated, no telemetry, no plugins.

mod base64;
mod json;
mod primitives;
mod process_facts;
mod rollout;
mod send_gate;
mod session_observe;
mod sha256;
mod upstream;
mod windows;
mod windows_anchor;
mod windows_inspect;
mod windows_lock;

use std::io::{BufRead, BufReader, Write};

use json::Json;

const UPSTREAM_REPOSITORY: &str = "AgentWorkforce/relay";
const UPSTREAM_REVISION: &str = "6c500d5f3b5f1407c476ad84a647087d1840c73a";
const UPSTREAM_CRATE: &str = "agent-relay-node";
/// KANSO facade protocol (not an upstream ABI; upstream has none).
const FACADE_PROTOCOL: &str = "kanso-native-helper/1";
const FACADE_ABI_VERSION: f64 = 1.0;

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

/// Facade inputs pinned by the JS transport. The Codex
/// executable is required and absolute by config; there is no
/// default and no PATH lookup here.
fn facade_config(request: &Json) -> Result<upstream::FacadeConfig, Json> {
    Ok(upstream::FacadeConfig {
        executable: field(request, "codexExecutable")?.to_string(),
        home: field(request, "codexHome")?.to_string(),
    })
}

/// JS-style platform name, so the builder compares directly
/// against its own platform value.
fn platform_name() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        std::env::consts::OS
    }
}

fn dispatch(request: &Json) -> Json {
    let op = match field(request, "op") {
        Ok(op) => op,
        Err(e) => return e,
    };
    match op {
        // Capability handshake (finding 11): observed by the
        // builder from the digest-matched binary before any
        // qualification. Relaycast client SDK is a build-graph
        // dependency only; no client is instantiated.
        "describe" => ok(Json::obj(vec![
            ("protocol", Json::string(FACADE_PROTOCOL)),
            ("abiVersion", Json::Num(FACADE_ABI_VERSION)),
            ("helper", Json::string("kanso-native-helper")),
            ("repository", Json::string(UPSTREAM_REPOSITORY)),
            ("revision", Json::string(UPSTREAM_REVISION)),
            ("features", Json::string("default-features=false")),
            ("nativeLinked", Json::Bool(true)),
            ("upstreamCrate", Json::string(UPSTREAM_CRATE)),
            ("relaycastBuildDependency", Json::Bool(true)),
            ("relaycastClientInstantiated", Json::Bool(false)),
            ("sessionMode", Json::string("existing-proxy")),
            ("hide", Json::string("Never")),
            ("loadedOnly", Json::Bool(true)),
            ("platform", Json::string(platform_name())),
            // Handle inspection exists only in the Windows build.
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
        ])),
        "loadedThreads" => match facade_config(request) {
            Ok(cfg) => match upstream::loaded_threads(&cfg) {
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
            match facade_config(request) {
                Ok(cfg) => match session_observe::observe_thread(&cfg, &thread_id) {
                    Ok(thread) => ok(Json::obj(vec![(
                        "thread",
                        Json::obj(vec![
                            ("id", Json::string(&thread.id)),
                            ("cwd", Json::string(&thread.cwd)),
                            ("model", Json::string(&thread.model)),
                            ("policy", Json::obj(vec![
                                ("sandbox", Json::string(&thread.sandbox)),
                                ("approval", Json::string(&thread.approval)),
                                ("networkAccess", Json::Bool(thread.network_access)),
                                ("mcpServers", Json::Arr(thread.mcp_servers.iter()
                                    .map(|name| Json::string(name)).collect())),
                                ("hookTrust", match &thread.hook_trust {
                                    Some(trust) => Json::string(trust),
                                    None => Json::Null,
                                }),
                            ])),
                        ]),
                    )])),
                    Err(session_observe::ObserveError::NotLoaded) =>
                        error("thread_not_loaded", true),
                    Err(session_observe::ObserveError::Failed) =>
                        error("native_unavailable", true),
                },
                Err(e) => e,
            }
        }
        "sendIfLoaded" => {
            let (thread_id, text, message_id) = match (
                field(request, "threadId"),
                field(request, "text"),
                field(request, "messageId"),
            ) {
                (Ok(t), Ok(x), Ok(m)) => {
                    (t.to_string(), x.to_string(), m.to_string())
                }
                _ => return error("invalid_request", true),
            };
            if request.get("hide").and_then(Json::as_str) != Some("Never") {
                return error("policy_mismatch", true);
            }
            let valid_until_ms = match request.get("validUntilMs") {
                Some(Json::Num(n)) if n.is_finite() => *n as i64,
                _ => return error("permit_expired", true),
            };
            match facade_config(request) {
                Ok(cfg) => {
                    use upstream::SendOutcome as Outcome;
                    match upstream::send(
                        &cfg,
                        &thread_id,
                        &message_id,
                        &text,
                        valid_until_ms,
                    ) {
                        Outcome::Submitted => ok(Json::obj(vec![(
                            "submitted",
                            Json::Bool(true),
                        )])),
                        Outcome::NotLoaded => {
                            error("thread_not_loaded", true)
                        }
                        Outcome::Refused => error("submit_refused", true),
                        Outcome::PermitExpired => {
                            error("permit_expired", true)
                        }
                        Outcome::Unavailable => {
                            error("native_unavailable", true)
                        }
                        Outcome::Ambiguous => {
                            error("submit_ambiguous", false)
                        }
                    }
                }
                Err(e) => e,
            }
        }
        "rolloutState" => {
            let path = match field(request, "rolloutPath") {
                Ok(v) => v,
                Err(e) => return e,
            };
            // KANSO state is authoritative; the upstream summary
            // must also load or the rollout is unreadable.
            if !upstream::rollout_summary_loads(path) {
                return error("rollout_unreadable", true);
            }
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
            let message_id = match field(request, "messageId") {
                Ok(v) => v.to_string(),
                Err(_) => return error("invalid_request", false),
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
                    // Trailer/chain authoritative; upstream turn
                    // lookup must agree or it is a mismatch.
                    Ok(receipt) => match upstream::turn_for(
                        &path,
                        &message_id,
                    ) {
                        None => error("receipt_mismatch", false),
                        Some(turn_id) => ok(Json::obj(vec![
                        ("sessionId", Json::string(&receipt.session_id)),
                        ("upstreamTurnId", Json::string(&turn_id)),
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
                    },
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
        "verifyProcess" => primitives::verify_process(request),
        _ => primitives::dispatch(request, op)
            .unwrap_or_else(|| error("invalid_request", true)),
    }
}
