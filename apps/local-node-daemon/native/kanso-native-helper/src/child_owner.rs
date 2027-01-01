//! `childSpawn`: long-lived owned-child session (like
//! `lockHold`, one process per child). The first stdin line is
//! the spawn request; the child is created suspended inside a
//! kill-on-close Job Object and the creation receipt is the
//! first stdout line. After that, stdin/stdout carry NDJSON
//! envelopes multiplexing control and the child's stdio:
//!   in:  {"k":"in","data":<base64>}      child stdin bytes
//!        {"k":"stdinEnd"}                 close child stdin
//!        {"k":"resume","id":N}            first execution
//!        {"k":"terminate","id":N}         kill the whole tree
//!        {"k":"verifyExit","id":N}        leader + job empty?
//!   out: {"k":"out"|"err","data":<base64>} child stdout/stderr
//!        {"k":"ack","id":N,"ok":bool,...}  control reply
//!        {"k":"exit","exitCode":N}         leader exited
//! Stdin EOF (daemon death included) terminates the job and
//! exits; helper death closes the job handle, which also kills
//! the tree. There is no path where the child outlives both.

use crate::base64;
use crate::json::Json;
use std::io::{BufRead, Write};

/// Quote one argument for a Windows command line (the standard
/// CommandLineToArgvW inverse): quote when empty or containing
/// space/tab/quote; backslashes double before a quote or at the
/// closing quote.
pub fn quote_arg(arg: &str) -> String {
    if !arg.is_empty()
        && !arg.chars().any(|c| matches!(c, ' ' | '\t' | '\n' | '\x0b' | '\x0c' | '"'))
    {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
                out.push(c);
            }
        }
    }
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

pub fn command_line(executable: &str, args: &[String]) -> String {
    let mut parts = vec![quote_arg(executable)];
    parts.extend(args.iter().map(|a| quote_arg(a)));
    parts.join(" ")
}

/// CREATE_UNICODE_ENVIRONMENT block: sorted `KEY=value\0`
/// entries, double-NUL terminated. Keys/values containing NUL
/// or `=` in a key are refused by the caller validation.
pub fn environment_block(env: &[(String, String)]) -> Vec<u16> {
    let mut sorted: Vec<_> = env.to_vec();
    sorted.sort_by(|a, b| a.0.to_uppercase().cmp(&b.0.to_uppercase()));
    let mut block: Vec<u16> = Vec::new();
    for (key, value) in &sorted {
        block.extend(format!("{key}={value}").encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

struct SpawnRequest {
    executable: String,
    args: Vec<String>,
    cwd: String,
    env: Vec<(String, String)>,
}

fn parse_request(request: &Json) -> Result<SpawnRequest, &'static str> {
    let text = |name: &str| {
        request
            .get(name)
            .and_then(Json::as_str)
            .filter(|s| !s.is_empty() && !s.contains('\0'))
            .map(str::to_string)
            .ok_or("invalid_request")
    };
    let executable = text("executable")?;
    let cwd = text("cwd")?;
    // Absolute Windows paths only; no PATH lookup, ever.
    let absolute = |p: &str| {
        let b = p.as_bytes();
        (b.len() >= 3 && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
            || p.starts_with("\\\\")
    };
    if !absolute(&executable) || !absolute(&cwd) {
        return Err("invalid_request");
    }
    let args = match request.get("args") {
        Some(Json::Arr(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .filter(|s| !s.contains('\0'))
                    .map(str::to_string)
                    .ok_or("invalid_request")
            })
            .collect::<Result<Vec<_>, _>>()?,
        _ => return Err("invalid_request"),
    };
    let env = match request.get("env") {
        Some(Json::Obj(map)) => map
            .iter()
            .map(|(key, value)| {
                let value = value
                    .as_str()
                    .filter(|s| !s.contains('\0'))
                    .ok_or("invalid_request")?;
                if key.is_empty() || key.contains('=') || key.contains('\0') {
                    return Err("invalid_request");
                }
                Ok((key.clone(), value.to_string()))
            })
            .collect::<Result<Vec<_>, _>>()?,
        _ => return Err("invalid_request"),
    };
    Ok(SpawnRequest { executable, args, cwd, env })
}

fn print_line(out: &std::sync::Mutex<impl Write>, value: Json) {
    if let Ok(mut guard) = out.lock() {
        let _ = writeln!(guard, "{}", value.to_string_compact());
        let _ = guard.flush();
    }
}

fn ack(id: f64, ok: bool, extra: Vec<(&str, Json)>) -> Json {
    let mut pairs = vec![
        ("k", Json::string("ack")),
        ("id", Json::Num(id)),
        ("ok", Json::Bool(ok)),
    ];
    pairs.extend(extra);
    Json::obj(pairs)
}

/// Entry point after the first request line was read. Returns
/// the process exit code.
pub fn child_owner(request: &Json, stdin: impl BufRead, stdout: impl Write + Send + 'static) -> i32 {
    let parsed = match parse_request(request) {
        Ok(parsed) => parsed,
        Err(code) => {
            let out = std::sync::Mutex::new(stdout);
            print_line(&out, crate::error(code, true));
            return 1;
        }
    };
    #[cfg(not(windows))]
    {
        let _ = (parsed, stdin);
        let out = std::sync::Mutex::new(stdout);
        print_line(&out, crate::error("native_unavailable:childSpawn", true));
        1
    }
    #[cfg(windows)]
    {
        run_windows(parsed, stdin, stdout)
    }
}

#[cfg(windows)]
fn run_windows(
    request: SpawnRequest,
    mut stdin: impl BufRead,
    stdout: impl Write + Send + 'static,
) -> i32 {
    use std::io::Read;
    use std::sync::{Arc, Mutex};
    let out = Arc::new(Mutex::new(stdout));
    let line = command_line(&request.executable, &request.args);
    let block = environment_block(&request.env);
    let mut child = match crate::windows_child::spawn_suspended(
        &request.executable, &line, &block, &request.cwd,
    ) {
        Ok(child) => child,
        Err((code, errno)) => {
            print_line(&out, Json::obj(vec![
                ("ok", Json::Bool(false)),
                ("code", Json::string(&code)),
                ("errno", Json::Num(errno as f64)),
                ("provenNotSubmitted", Json::Bool(true)),
            ]));
            return 1;
        }
    };
    print_line(&out, crate::ok(Json::obj(vec![
        ("pid", Json::Num(child.pid as f64)),
        ("creationIdentity", Json::string(&child.creation_identity)),
        ("suspended", Json::Bool(true)),
        ("jobAssigned", Json::Bool(true)),
    ])));
    // Forward child stdout/stderr as envelopes. Both threads end
    // at pipe EOF when the tree exits.
    let forward = |mut pipe: std::fs::File, kind: &'static str,
                   end_kind: &'static str| {
        let out = Arc::clone(&out);
        std::thread::spawn(move || {
            let mut buffer = [0u8; 16384];
            loop {
                match pipe.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => print_line(&out, Json::obj(vec![
                        ("k", Json::string(kind)),
                        ("data", Json::string(&base64::encode(&buffer[..n]))),
                    ])),
                }
            }
            print_line(&out, Json::obj(vec![
                ("k", Json::string(end_kind)),
            ]));
        })
    };
    let _stdout_thread = child.stdout.take()
        .map(|pipe| forward(pipe, "out", "stdoutEnd"));
    let _stderr_thread = child.stderr.take()
        .map(|pipe| forward(pipe, "err", "stderrEnd"));
    // Leader-exit watcher: spontaneous exit is reported without
    // waiting for the next control frame.
    {
        let out = Arc::clone(&out);
        let handle = child.leader_handle();
        std::thread::spawn(move || {
            if let Some(code) =
                crate::windows_child::SpawnedChild::wait_leader(handle)
            {
                print_line(&out, Json::obj(vec![
                    ("k", Json::string("exit")),
                    ("exitCode", Json::Num(code as f64)),
                ]));
            }
        });
    }
    let mut child_stdin = child.stdin.take();
    let mut exit_reported = false;
    let mut input = String::new();
    loop {
        input.clear();
        match stdin.read_line(&mut input) {
            // EOF or read error: the owner is gone. Kill the
            // tree; never leave it running unsupervised.
            Ok(0) | Err(_) => {
                let _ = child.terminate_tree();
                break;
            }
            Ok(_) => {}
        }
        let Ok(frame) = crate::json::parse(input.trim()) else {
            let _ = child.terminate_tree();
            break;
        };
        if !exit_reported {
            if let Some(code) = child.leader_exit_code() {
                exit_reported = true;
                print_line(&out, Json::obj(vec![
                    ("k", Json::string("exit")),
                    ("exitCode", Json::Num(code as f64)),
                ]));
            }
        }
        let id = match frame.get("id") {
            Some(Json::Num(n)) => *n,
            _ => 0.0,
        };
        match frame.get("k").and_then(Json::as_str) {
            Some("in") => {
                let data = frame
                    .get("data")
                    .and_then(Json::as_str)
                    .and_then(|s| base64::decode(s).ok());
                match (data, child_stdin.as_mut()) {
                    (Some(bytes), Some(pipe)) => {
                        if pipe.write_all(&bytes).and_then(|()| pipe.flush()).is_err() {
                            child_stdin = None;
                        }
                    }
                    _ => child_stdin = None,
                }
            }
            Some("stdinEnd") => child_stdin = None,
            Some("resume") => match child.resume() {
                Ok(()) => print_line(&out, ack(id, true, vec![])),
                Err((code, errno)) => print_line(&out, ack(id, false, vec![
                    ("code", Json::string(&code)),
                    ("errno", Json::Num(errno as f64)),
                ])),
            },
            Some("terminate") => match child.terminate_tree() {
                Ok(()) => print_line(&out, ack(id, true, vec![])),
                Err((code, errno)) => print_line(&out, ack(id, false, vec![
                    ("code", Json::string(&code)),
                    ("errno", Json::Num(errno as f64)),
                ])),
            },
            Some("verifyExit") => {
                let exited = child.verify_exit();
                if exited && !exit_reported {
                    if let Some(code) = child.leader_exit_code() {
                        exit_reported = true;
                        print_line(&out, Json::obj(vec![
                            ("k", Json::string("exit")),
                            ("exitCode", Json::Num(code as f64)),
                        ]));
                    }
                }
                print_line(&out, ack(id, true, vec![
                    ("exited", Json::Bool(exited)),
                ]));
            }
            _ => {
                let _ = child.terminate_tree();
                break;
            }
        }
    }
    // No join: a wedged descendant holding a pipe must not hang
    // helper exit. Process exit closes the job handle, which
    // kills whatever tree remains.
    drop(child);
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoting_follows_command_line_to_argv() {
        assert_eq!(quote_arg("app-server"), "app-server");
        assert_eq!(quote_arg(""), "\"\"");
        assert_eq!(quote_arg("a b"), "\"a b\"");
        assert_eq!(quote_arg("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_arg("a\\ b"), "\"a\\ b\"");
        assert_eq!(quote_arg("a b\\"), "\"a b\\\\\"");
        assert_eq!(quote_arg("C:\\Program Files\\codex.exe"),
            "\"C:\\Program Files\\codex.exe\"");
        assert_eq!(
            command_line("C:\\codex.exe", &["app-server".into()]),
            "C:\\codex.exe app-server");
    }

    #[test]
    fn environment_block_is_sorted_and_double_nul() {
        let block = environment_block(&[
            ("b".into(), "2".into()),
            ("A".into(), "1".into()),
        ]);
        let text: String = block.iter().map(|u| *u as u8 as char).collect();
        assert_eq!(text, "A=1\0b=2\0\0");
    }

    #[test]
    fn request_refuses_relative_paths_and_bad_env() {
        let bad = crate::json::parse(
            r#"{"executable":"codex.exe","args":[],"cwd":"C:\\w","env":{}}"#,
        ).unwrap();
        assert!(parse_request(&bad).is_err());
        let bad_env = crate::json::parse(
            r#"{"executable":"C:\\c.exe","args":[],"cwd":"C:\\w","env":{"A=B":"1"}}"#,
        ).unwrap();
        assert!(parse_request(&bad_env).is_err());
        let good = crate::json::parse(
            r#"{"executable":"C:\\c.exe","args":["app-server"],"cwd":"C:\\w","env":{"CODEX_HOME":"C:\\h"}}"#,
        ).unwrap();
        assert!(parse_request(&good).is_ok());
    }
}
