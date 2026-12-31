//! kanso-native-helper: one JSON request on stdin, one JSON response
//! on stdout, then exit. The daemon owns claim/admission/journal/ACK;
//! this helper only observes and, for sendIfLoaded, submits into an
//! already-loaded Codex thread. No Relaycast, telemetry or plugins.

mod app_server;
mod json;
mod rollout;
mod windows;

use std::io::Read;

use app_server::{AppServer, SendRefusal};
use json::Json;

const UPSTREAM_REPOSITORY: &str = "AgentWorkforce/relay";
const UPSTREAM_REVISION: &str = "6c500d5f3b5f1407c476ad84a647087d1840c73a";

fn main() {
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        respond(error("invalid_request", true));
        return;
    }
    let request = match json::parse(input.trim()) {
        Ok(value) => value,
        Err(_) => {
            respond(error("invalid_request", true));
            return;
        }
    };
    respond(dispatch(&request));
}

fn respond(value: Json) {
    println!("{}", value.to_string_compact());
}

fn ok(result: Json) -> Json {
    Json::obj(vec![("ok", Json::Bool(true)), ("result", result)])
}

fn error(code: &str, proven_not_submitted: bool) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::string(code)),
        ("provenNotSubmitted", Json::Bool(proven_not_submitted)),
    ])
}

fn field<'a>(request: &'a Json, name: &str) -> Result<&'a str, Json> {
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
            ("nativeLinked", Json::Bool(true)),
            ("relaycast", Json::Bool(false)),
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
                        ("idle", Json::Bool(state.idle)),
                        ("hiddenWaiting", Json::Bool(state.hidden_waiting)),
                        ("approvalPending", Json::Bool(state.approval_pending)),
                        ("tornTail", Json::Bool(state.torn_tail)),
                        ("lastEvent", Json::string(&state.last_event)),
                    ]))
                }
                Err(_) => error("rollout_unreadable", true),
            }
        }
        "observeReceipt" => {
            let path = match field(request, "rolloutPath") {
                Ok(v) => v,
                Err(e) => return e,
            };
            let command_id = match field(request, "commandId") {
                Ok(v) => v,
                Err(e) => return e,
            };
            match std::fs::read_to_string(path) {
                Ok(text) => ok(Json::obj(vec![(
                    "found",
                    Json::Bool(rollout::find_receipt(&text, command_id).is_some()),
                )])),
                Err(_) => error("receipt_unreadable", false),
            }
        }
        "inspectByHandle" => {
            let path = match field(request, "path") {
                Ok(v) => v,
                Err(e) => return e,
            };
            match windows::inspect_by_handle(path) {
                Ok(facts) => ok(Json::obj(vec![
                    ("identity", Json::string(&facts.identity)),
                    ("isDirectory", Json::Bool(facts.is_directory)),
                    ("reparseTag", Json::Num(facts.reparse_tag as f64)),
                    ("hardlinkCount", Json::Num(facts.hardlink_count as f64)),
                    (
                        "alternateDataStreams",
                        Json::Arr(
                            facts
                                .alternate_data_streams
                                .iter()
                                .map(|s| Json::string(s))
                                .collect(),
                        ),
                    ),
                ])),
                Err(e) => primitive_error(e),
            }
        }
        "appendWriteThrough" => {
            let path = match field(request, "path") {
                Ok(v) => v,
                Err(e) => return e,
            };
            let text = match field(request, "text") {
                Ok(v) => v,
                Err(e) => return e,
            };
            match windows::append_write_through(path, text.as_bytes()) {
                Ok(()) => ok(Json::obj(vec![])),
                Err(e) => primitive_error(e),
            }
        }
        "moveReplace" => {
            let tmp = match field(request, "tmpPath") {
                Ok(v) => v,
                Err(e) => return e,
            };
            let final_path = match field(request, "finalPath") {
                Ok(v) => v,
                Err(e) => return e,
            };
            match windows::move_replace(tmp, final_path) {
                Ok(()) => ok(Json::obj(vec![])),
                Err(e) => primitive_error(e),
            }
        }
        "createProtected" => {
            let path = match field(request, "path") {
                Ok(v) => v,
                Err(e) => return e,
            };
            let owner_sid = match field(request, "ownerSid") {
                Ok(v) => v,
                Err(e) => return e,
            };
            let directory = request.get("kind").and_then(Json::as_str) == Some("directory");
            let allow_system =
                request.get("allowSystem") == Some(&Json::Bool(true));
            match windows::create_protected(path, directory, owner_sid, allow_system) {
                Ok(()) => ok(Json::obj(vec![])),
                Err(e) => primitive_error(e),
            }
        }
        "verifyProcess" => {
            let pid = match request.get("pid") {
                Some(Json::Num(n)) if *n > 0.0 => *n as u32,
                _ => return error("invalid_request", true),
            };
            match windows::verify_process(pid) {
                Ok(identity) => ok(Json::obj(vec![(
                    "identity",
                    Json::string(&identity),
                )])),
                Err(e) => primitive_error(e),
            }
        }
        _ => error("invalid_request", true),
    }
}

fn primitive_error(e: windows::PrimitiveError) -> Json {
    let code = if e.code.starts_with("native_unavailable") {
        "native_unavailable"
    } else {
        "native_primitive_failed"
    };
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::string(code)),
        ("detail", Json::string(&e.code)),
        ("errno", Json::Num(e.errno as f64)),
        ("provenNotSubmitted", Json::Bool(true)),
    ])
}
