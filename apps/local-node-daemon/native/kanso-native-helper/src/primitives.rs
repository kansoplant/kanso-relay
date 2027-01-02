//! JSON dispatch for Windows durability primitive ops, kept out
//! of `main.rs` (one readable module per dispatch). `lockHold`
//! is persistent and handled by `main` with the live stdin.

use crate::json::Json;
use crate::windows::{ExpectedIdentity, GuardPolicy, PathFacts, PrimitiveError};
use crate::{
    base64, error, field, ok, upstream, windows, windows_anchor,
    windows_inspect,
};

pub const OPS: [&str; 18] = [
    "describe",
    "loadedThreads",
    "readThread",
    "sendIfLoaded",
    "rolloutState",
    "observeReceipt",
    "inspectByHandle",
    "lockHold",
    "appendWriteThrough",
    "flushFile",
    "createProtected",
    "writeAnchorTmp",
    "flushAnchorTmp",
    "moveReplace",
    "readAnchor",
    "removeTmp",
    "verifyProcess",
    "childSpawn",
];

fn facts_json(facts: &PathFacts) -> Json {
    let acl = match &facts.acl {
        Some(acl) => Json::obj(vec![
            ("protectedDacl", Json::Bool(acl.protected_dacl)),
            ("ownerSid", Json::string(&acl.owner_sid)),
            (
                "aces",
                Json::Arr(
                    acl.aces
                        .iter()
                        .map(|ace| {
                            Json::obj(vec![
                                ("sid", Json::string(&ace.sid)),
                                (
                                    "type",
                                    Json::string(if ace.deny { "deny" } else { "allow" }),
                                ),
                                ("rights", Json::string(ace.rights)),
                            ])
                        })
                        .collect(),
                ),
            ),
        ]),
        None => Json::Null,
    };
    Json::obj(vec![
        ("exists", Json::Bool(facts.exists)),
        ("kind", Json::string(facts.kind)),
        ("isReparse", Json::Bool(facts.is_reparse)),
        ("reparseTag", Json::Num(facts.reparse_tag as f64)),
        ("hardLinkCount", Json::Num(facts.hard_link_count as f64)),
        ("identity", Json::string(&facts.identity)),
        ("mode", Json::Null),
        ("acl", acl),
        (
            "alternateDataStreams",
            Json::Arr(
                facts
                    .alternate_data_streams
                    .iter()
                    .map(|name| Json::string(name))
                    .collect(),
            ),
        ),
        (
            "finalPath",
            match &facts.final_path {
                Some(path) => Json::string(path),
                None => Json::Null,
            },
        ),
    ])
}

pub fn primitive_error(e: PrimitiveError) -> Json {
    // Guard refusals keep their distinct reason as the top-level
    // code; Win32 failures carry the numeric errno for JS
    // classification (sharing violation, lock held, disk full).
    let code = if e.code.starts_with("native_unavailable") {
        "native_unavailable".to_string()
    } else if e.code.starts_with("inspection_unknown") {
        "inspection_unknown".to_string()
    } else if e.code.starts_with("guard_") {
        e.code.clone()
    } else {
        "native_primitive_failed".to_string()
    };
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::string(&code)),
        ("detail", Json::string(&e.code)),
        ("errno", Json::Num(e.errno as f64)),
        // Post-mutation failures are unknown outcomes, never
        // proof of non-submission.
        ("provenNotSubmitted", Json::Bool(!e.is_unknown_outcome())),
    ])
}

fn bytes_field(request: &Json) -> Result<Option<Vec<u8>>, Json> {
    match request.get("bytesBase64") {
        None => Ok(None),
        Some(Json::Str(text)) => base64::decode(text)
            .map(Some)
            .map_err(|_| error("invalid_request", true)),
        Some(_) => Err(error("invalid_request", true)),
    }
}

/// The single enforced production schema for ACL policy is the
/// nested `guard: {ownerSid, allowSystem}` object. Absent,
/// malformed, or shadowed by legacy top-level fields refuses
/// `invalid_request` — a production mutation never runs unguarded.
fn guard_field(request: &Json) -> Result<GuardPolicy, Json> {
    if request.get("ownerSid").is_some() || request.get("allowSystem").is_some() {
        return Err(error("invalid_request", true));
    }
    let guard = request.get("guard").ok_or_else(|| error("invalid_request", true))?;
    let owner_sid = guard
        .get("ownerSid")
        .and_then(Json::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| error("invalid_request", true))?;
    let allow_system = match guard.get("allowSystem") {
        Some(Json::Bool(v)) => *v,
        _ => return Err(error("invalid_request", true)),
    };
    Ok(GuardPolicy { owner_sid: owner_sid.to_string(), allow_system })
}

/// Pinned append-target identity; both fields mandatory non-empty.
fn expected_field(request: &Json) -> Result<ExpectedIdentity, Json> {
    let field = |name: &str| {
        request.get(name).and_then(Json::as_str).filter(|s| !s.is_empty())
            .map(str::to_string).ok_or_else(|| error("invalid_request", true))
    };
    Ok(ExpectedIdentity {
        identity: field("expectedIdentity")?,
        final_path: field("expectedFinalPath")?,
    })
}

fn empty(result: Result<(), PrimitiveError>) -> Json {
    match result {
        Ok(()) => ok(Json::obj(vec![])),
        Err(e) => primitive_error(e),
    }
}

/// Composed process verification: KANSO Windows facts (pid +
/// creation time + image) AND upstream session facts (uid,
/// start, live thread, running server, trusted executable,
/// login, actual process env) must agree on the same process,
/// re-observed after the upstream check so a recycled pid
/// cannot inherit the verdict. Env provenance is "verified"
/// only on a real read of both pinned homes from the target
/// process environment, else "unknown" with no env map.
pub fn verify_process(request: &Json) -> Json {
    let pid = match request.get("pid") {
        Some(Json::Num(n)) if *n > 0.0 => *n as u32,
        _ => return error("invalid_request", true),
    };
    let (thread_id, cfg) = match (
        field(request, "threadId"),
        field(request, "codexExecutable"),
        field(request, "codexHome"),
    ) {
        (Ok(t), Ok(executable), Ok(home)) => (t.to_string(), upstream::FacadeConfig {
            executable: executable.to_string(), home: home.to_string(),
        }),
        _ => return error("invalid_request", true),
    };
    let facts = match windows::verify_process(pid) {
        Ok(facts) => facts,
        Err(e) => return primitive_error(e),
    };
    let observed = match upstream::verify_process(
        &cfg, pid, &thread_id, &facts.executable, &facts.start_time,
    ) {
        Ok(observed) => observed,
        Err(_) => return error("process_unverified", true),
    };
    // Re-observe the Windows identity after the upstream check:
    // pid, creation stamp, image and identity must be exactly
    // the process that was verified (recycled-pid guard).
    match windows::verify_process(pid) {
        Ok(after) if after.pid == facts.pid
            && after.start_time == facts.start_time
            && after.executable == facts.executable
            && after.identity == facts.identity => {}
        _ => return error("process_unverified", true),
    }
    let (provenance, env_json) = match &observed.env_observed {
        Some(env) => ("verified", Json::obj(env.iter()
            .map(|(name, value)| (name.as_str(), Json::string(value)))
            .collect())),
        None => ("unknown", Json::Null),
    };
    ok(Json::obj(vec![
        ("pid", Json::Num(facts.pid as f64)),
        ("startTime", Json::string(&facts.start_time)),
        ("executable", Json::string(&facts.executable)),
        ("identity", Json::string(&facts.identity)),
        ("envProvenance", Json::string(provenance)),
        ("envObserved", env_json),
    ]))
}

/// Returns None when `op` is not a durability primitive op, so
/// `main` can fall through to its own invalid_request refusal.
pub fn dispatch(request: &Json, op: &str) -> Option<Json> {
    Some(match op {
        "inspectByHandle" => {
            let path = match field(request, "path") {
                Ok(v) => v,
                Err(e) => return Some(e),
            };
            match windows_inspect::inspect_by_handle(path) {
                Ok(facts) => ok(facts_json(&facts)),
                Err(e) => primitive_error(e),
            }
        }
        "appendWriteThrough" => {
            let path = match field(request, "path") {
                Ok(v) => v.to_string(),
                Err(e) => return Some(e),
            };
            let bytes = match bytes_field(request) {
                Ok(Some(bytes)) => {
                    if request.get("text").is_some() {
                        // Ambiguous payload: refuse, never pick one.
                        return Some(error("invalid_request", true));
                    }
                    bytes
                }
                Ok(None) => match field(request, "text") {
                    Ok(text) => text.as_bytes().to_vec(),
                    Err(e) => return Some(e),
                },
                Err(e) => return Some(e),
            };
            let guard = match guard_field(request) {
                Ok(guard) => guard,
                Err(e) => return Some(e),
            };
            let expected = match expected_field(request) {
                Ok(expected) => expected,
                Err(e) => return Some(e),
            };
            empty(windows::append_write_through(&path, &bytes, &guard, &expected))
        }
        "flushFile" => {
            let path = match field(request, "path") {
                Ok(v) => v.to_string(),
                Err(e) => return Some(e),
            };
            let guard = match guard_field(request) {
                Ok(guard) => guard,
                Err(e) => return Some(e),
            };
            let expected = match expected_field(request) {
                Ok(expected) => expected,
                Err(e) => return Some(e),
            };
            empty(windows::flush_file(&path, &guard, &expected))
        }
        "moveReplace" => {
            let tmp = match field(request, "tmpPath") {
                Ok(v) => v,
                Err(e) => return Some(e),
            };
            let final_path = match field(request, "finalPath") {
                Ok(v) => v,
                Err(e) => return Some(e),
            };
            empty(windows::move_replace(tmp, final_path))
        }
        "createProtected" => {
            let path = match field(request, "path") {
                Ok(v) => v,
                Err(e) => return Some(e),
            };
            let guard = match guard_field(request) {
                Ok(guard) => guard,
                Err(e) => return Some(e),
            };
            let directory = request.get("kind").and_then(Json::as_str) == Some("directory");
            empty(windows::create_protected(
                path,
                directory,
                &guard.owner_sid,
                guard.allow_system,
            ))
        }
        "writeAnchorTmp" => {
            let path = match field(request, "path") {
                Ok(v) => v.to_string(),
                Err(e) => return Some(e),
            };
            let guard = match guard_field(request) {
                Ok(guard) => guard,
                Err(e) => return Some(e),
            };
            let bytes = match bytes_field(request) {
                Ok(Some(bytes)) => bytes,
                _ => return Some(error("invalid_request", true)),
            };
            empty(windows_anchor::write_anchor_tmp(
                &path,
                &bytes,
                &guard.owner_sid,
                guard.allow_system,
            ))
        }
        "flushAnchorTmp" => {
            let path = match field(request, "path") {
                Ok(v) => v,
                Err(e) => return Some(e),
            };
            empty(windows_anchor::flush_anchor_tmp(path))
        }
        "readAnchor" => {
            let path = match field(request, "path") {
                Ok(v) => v,
                Err(e) => return Some(e),
            };
            match windows_anchor::read_anchor(path) {
                Ok(bytes) => ok(Json::obj(vec![(
                    "bytesBase64",
                    Json::string(&base64::encode(&bytes)),
                )])),
                Err(e) => primitive_error(e),
            }
        }
        "removeTmp" => {
            let path = match field(request, "path") {
                Ok(v) => v,
                Err(e) => return Some(e),
            };
            empty(windows_anchor::remove_tmp(path))
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code_of(request: &str, op: &str) -> String {
        let parsed = crate::json::parse(request).unwrap();
        let env = dispatch(&parsed, op).unwrap();
        env.get("code").and_then(Json::as_str).unwrap_or("ok").to_string()
    }

    // Adapter-to-dispatch contract: the exact wire shape the JS
    // adapter sends (helper-primitives.test.mjs asserts it too).
    // On non-Windows a schema-valid request reaches the stub and
    // refuses native_unavailable; schema breaches refuse first.
    #[test]
    fn production_schema_requires_nested_guard_and_identity() {
        let valid = r#"{"op":"appendWriteThrough","path":"C:\\k\\s.log",
            "bytesBase64":"ZnJhbWU=",
            "guard":{"ownerSid":"S-1-5-21-1000","allowSystem":false},
            "expectedIdentity":"vol1:file42",
            "expectedFinalPath":"C:\\k\\s.log"}"#;
        #[cfg(not(windows))]
        assert_eq!(code_of(valid, "appendWriteThrough"), "native_unavailable");
        // Legacy top-level policy (the PR #127 defect) refuses.
        let legacy = r#"{"op":"appendWriteThrough","path":"C:\\k\\s.log",
            "bytesBase64":"ZnJhbWU=","ownerSid":"S-1-5-21-1000",
            "allowSystem":false,"expectedIdentity":"vol1:file42",
            "expectedFinalPath":"C:\\k\\s.log"}"#;
        assert_eq!(code_of(legacy, "appendWriteThrough"), "invalid_request");
        // Missing guard, missing identity, non-bool allowSystem.
        for bad in [
            r#"{"path":"p","bytesBase64":"Zg==","expectedIdentity":"i","expectedFinalPath":"f"}"#,
            r#"{"path":"p","bytesBase64":"Zg==","guard":{"ownerSid":"S-1-5-18","allowSystem":true}}"#,
            r#"{"path":"p","bytesBase64":"Zg==","guard":{"ownerSid":"S-1-5-18"},
                "expectedIdentity":"i","expectedFinalPath":"f"}"#,
        ] {
            assert_eq!(code_of(bad, "appendWriteThrough"), "invalid_request");
        }
        assert_eq!(
            code_of(r#"{"path":"p"}"#, "flushFile"), "invalid_request");
        assert_eq!(
            code_of(r#"{"path":"p","kind":"file"}"#, "createProtected"),
            "invalid_request");
    }
}
