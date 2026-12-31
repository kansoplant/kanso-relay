//! Persistent single-writer lock holder. Unlike the one-shot ops,
//! `lockHold` keeps the process alive holding LockFileEx until the
//! parent closes stdin (EOF) or drops a `.release` sibling; the OS
//! also releases the lock if this process dies, so no stale lock
//! file is ever deleted by hand. The ready file is the sync point:
//! the parent waits for it instead of guessing from process state.
//! While held, a file inbox beside the ready marker dispatches
//! journal/anchor mutations in THIS process, so a mutation's
//! lifetime is tied to the LockFileEx owner and can never
//! outlive it in a worker. File IPC is deliberate: the parent
//! blocks its event loop while waiting synchronously, so async
//! stdin writes after the first could never flush; synchronous
//! file publish/poll progresses regardless. Stdin carries only
//! the initial request and the parent-death EOF.

use crate::json::Json;
use std::io::{BufRead, Write};

/// NTFS paths are case-insensitive and slash-tolerant; the ready
/// file must never be the lock file itself.
pub fn same_path_loose(a: &str, b: &str) -> bool {
    let norm = |p: &str| {
        p.replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    };
    norm(a) == norm(b)
}

fn print_line(out: &mut impl Write, value: Json) {
    let _ = writeln!(out, "{}", value.to_string_compact());
    let _ = out.flush();
}

fn error_line(code: &str, detail: &str, errno: i64) -> Json {
    Json::obj(vec![
        ("ok", Json::Bool(false)),
        ("code", Json::string(code)),
        ("detail", Json::string(detail)),
        ("errno", Json::Num(errno as f64)),
        ("provenNotSubmitted", Json::Bool(true)),
    ])
}

/// CREATE_ALWAYS ready file: `{"locked":true}` or
/// `{"locked":false,"errno":N}`. Best-effort on the failure path —
/// the JSON line on stdout still reports the outcome.
fn write_ready(ready_path: &str, locked: bool, errno: i64) -> bool {
    let body = if locked {
        "{\"locked\":true}".to_string()
    } else {
        format!("{{\"locked\":false,\"errno\":{errno}}}")
    };
    std::fs::write(ready_path, body).is_ok()
}

/// Ops allowed to run inside the holder; reads stay one-shot.
const MUTATING_OPS: [&str; 7] = [
    "appendWriteThrough",
    "flushFile",
    "createProtected",
    "writeAnchorTmp",
    "flushAnchorTmp",
    "moveReplace",
    "removeTmp",
];

fn write_response(response_path: &str, value: Json) {
    // Temp sibling + rename: the parent polls the response path
    // and must never observe a torn envelope.
    let tmp = format!("{response_path}.tmp-{}", std::process::id());
    if std::fs::write(&tmp, value.to_string_compact()).is_ok()
        && std::fs::rename(&tmp, response_path).is_err()
    {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Execute one inbox request file in this holder process. The
/// request is consumed BEFORE dispatch by an atomic rename to a
/// `.claimed` sibling the inbox scan never matches, so it can
/// never replay — not even if deleting it afterwards fails. If
/// the consume rename itself fails, the mutation is NOT
/// dispatched (proven not submitted) and `false` is returned so
/// `serve` never retries this request: a later success after
/// the parent was told "not submitted" would be a replay. The
/// envelope is renamed into the response path; malformed input
/// still answers, so the parent never waits blind.
pub fn handle_mutation(request_path: &str, response_path: &str) -> bool {
    let claimed_path = format!("{request_path}.claimed");
    if let Err(e) = std::fs::rename(request_path, &claimed_path) {
        write_response(
            response_path,
            error_line(
                "native_primitive_failed",
                "lockMutation:requestConsumeFailed",
                e.raw_os_error().unwrap_or(0) as i64,
            ),
        );
        return false;
    }
    let body = std::fs::read_to_string(&claimed_path);
    // Best-effort cleanup: the claimed name is outside the inbox
    // pattern, so a failed delete cannot replay the mutation;
    // the parent also unlinks this sibling when it settles.
    let _ = std::fs::remove_file(&claimed_path);
    let envelope = match body {
        Err(_) => {
            error_line("invalid_request", "lockMutation:requestReadFailed", 0)
        }
        Ok(body) => match crate::json::parse(body.trim()) {
            Ok(request) => {
                let op = request.get("op").and_then(Json::as_str).unwrap_or("");
                if MUTATING_OPS.contains(&op) {
                    crate::primitives::dispatch(&request, op)
                        .unwrap_or_else(|| error_line("invalid_request", op, 0))
                } else {
                    error_line("invalid_request", "lockMutation:opNotMutating", 0)
                }
            }
            Err(_) => {
                error_line("invalid_request", "lockMutation:badRequest", 0)
            }
        },
    };
    write_response(response_path, envelope);
    true
}

/// Pending inbox requests: `<ready>.req-<16 hex>` siblings only,
/// in name order; staging/response/foreign siblings never dispatch.
fn inbox_requests(ready_path: &str) -> Vec<(String, String)> {
    let ready = std::path::Path::new(ready_path);
    let (Some(dir), Some(base)) = (ready.parent(), ready.file_name()) else {
        return Vec::new();
    };
    let prefix = format!("{}.req-", base.to_string_lossy());
    let mut found = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_prefix(&prefix) else { continue };
            if id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
                found.push((
                    entry.path().to_string_lossy().into_owned(),
                    format!("{ready_path}.res-{id}"),
                ));
            }
        }
    }
    found.sort();
    found
}

/// Serve the file inbox until release: a `<ready>.release`
/// sibling, stdin EOF (parent death) or a legacy `release` line.
/// Mutations dispatch sequentially here; a release observed
/// mid-mutation applies only after it completes, so unlock
/// never races an in-flight write. The stdin watcher thread
/// only flips the closing flag and is detached: process exit
/// follows unlock regardless.
pub fn serve(mut stdin: impl BufRead + Send + 'static, ready_path: &str) {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    let closing = Arc::new(AtomicBool::new(false));
    let watcher_flag = Arc::clone(&closing);
    std::thread::spawn(move || {
        let mut line = String::new();
        loop {
            line.clear();
            match stdin.read_line(&mut line) {
                Ok(0) => break, // EOF: parent death
                Ok(_) if line.trim() == "release" => break,
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        watcher_flag.store(true, Ordering::SeqCst);
    });
    let release_path = format!("{ready_path}.release");
    // Requests whose consume rename failed were answered
    // proven-not-submitted; never dispatch them on a later poll
    // even if the file becomes consumable afterwards.
    let mut consume_failed = std::collections::HashSet::new();
    loop {
        if closing.load(Ordering::SeqCst)
            || std::path::Path::new(&release_path).exists()
        {
            break;
        }
        let requests: Vec<_> = inbox_requests(ready_path)
            .into_iter()
            .filter(|(request_path, _)| !consume_failed.contains(request_path))
            .collect();
        if requests.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(2));
            continue;
        }
        for (request_path, response_path) in requests {
            if !handle_mutation(&request_path, &response_path) {
                consume_failed.insert(request_path);
            }
        }
    }
    let _ = std::fs::remove_file(&release_path);
}

/// Returns the process exit code: 0 after a clean release, nonzero
/// when the lock was never held.
pub fn lock_hold(
    path: &str,
    ready_path: &str,
    stdin: impl BufRead + Send + 'static,
    out: &mut impl Write,
) -> i32 {
    if same_path_loose(path, ready_path) {
        print_line(
            out,
            error_line("invalid_request", "lockHold:readyPathEqualsPath", 0),
        );
        return 2;
    }
    #[cfg(windows)]
    {
        imp::run(path, ready_path, stdin, out)
    }
    #[cfg(not(windows))]
    {
        let _ = stdin;
        // Fail closed, but still write the ready file so a parent
        // waiting on it terminates instead of hanging.
        write_ready(ready_path, false, 0);
        print_line(
            out,
            error_line("native_unavailable", "native_unavailable:lockHold", 0),
        );
        1
    }
}

#[cfg(windows)]
mod imp {
    use super::{error_line, print_line, write_ready, Json};
    use crate::windows::imp::{
        ensure_plain_file, last_error, open, Handle, FILE_FLAG_OPEN_REPARSE_POINT, GENERIC_READ,
        GENERIC_WRITE, OPEN_ALWAYS,
    };
    use std::io::{BufRead, Write};

    const LOCKFILE_FAIL_IMMEDIATELY: u32 = 0x1;
    const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x2;

    #[repr(C)]
    #[derive(Default)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        event: Handle,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LockFileEx(
            handle: Handle,
            flags: u32,
            reserved: u32,
            bytes_low: u32,
            bytes_high: u32,
            overlapped: *mut Overlapped,
        ) -> i32;
        fn UnlockFileEx(
            handle: Handle,
            reserved: u32,
            bytes_low: u32,
            bytes_high: u32,
            overlapped: *mut Overlapped,
        ) -> i32;
    }

    pub fn run(
        path: &str,
        ready_path: &str,
        stdin: impl BufRead + Send + 'static,
        out: &mut impl Write,
    ) -> i32 {
        // Share mode 0: a second holder fails at CreateFileW with
        // ERROR_SHARING_VIOLATION before it can even ask for the
        // lock. OPEN_ALWAYS because the lock file may pre-exist
        // from protected provisioning (the expected path) or be
        // created here with the parent directory's inherited ACL —
        // provisioning, not this op, owns the DACL assertion.
        let handle = match open(
            path,
            GENERIC_READ | GENERIC_WRITE,
            0,
            OPEN_ALWAYS,
            FILE_FLAG_OPEN_REPARSE_POINT,
        ) {
            Ok(handle) => handle,
            Err(e) => {
                write_ready(ready_path, false, e.errno);
                print_line(out, error_line("native_primitive_failed", &e.code, e.errno));
                return 1;
            }
        };
        if let Err(e) = ensure_plain_file(handle.0) {
            write_ready(ready_path, false, e.errno);
            print_line(out, error_line("guard_refused", &e.code, e.errno));
            return 1;
        }
        let mut overlapped = Overlapped::default();
        let locked = unsafe {
            LockFileEx(
                handle.0,
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                u32::MAX,
                u32::MAX,
                &mut overlapped,
            )
        };
        if locked == 0 {
            let e = last_error("LockFileEx");
            write_ready(ready_path, false, e.errno);
            print_line(out, error_line("native_primitive_failed", &e.code, e.errno));
            return 1;
        }
        if !write_ready(ready_path, true, 0) {
            // Held but unannounced is useless to the parent: release
            // and fail instead of holding a lock nobody can see.
            unsafe {
                UnlockFileEx(handle.0, 0, u32::MAX, u32::MAX, &mut overlapped);
            }
            print_line(
                out,
                error_line("native_primitive_failed", "lockHold:readyWriteFailed", 0),
            );
            return 1;
        }
        print_line(
            out,
            Json::obj(vec![
                ("ok", Json::Bool(true)),
                (
                    "result",
                    Json::obj(vec![("locked", Json::Bool(true))]),
                ),
            ]),
        );
        // Block serving the file inbox until release/EOF.
        // Parent death closes the pipe, so EOF is the
        // crash-release path; process death releases via the OS.
        super::serve(stdin, ready_path);
        let mut overlapped = Overlapped::default();
        unsafe {
            UnlockFileEx(handle.0, 0, u32::MAX, u32::MAX, &mut overlapped);
        }
        let ready_removed = std::fs::remove_file(ready_path).is_ok();
        print_line(
            out,
            Json::obj(vec![
                ("ok", Json::Bool(true)),
                (
                    "result",
                    Json::obj(vec![
                        ("locked", Json::Bool(false)),
                        ("released", Json::Bool(true)),
                        ("readyRemoved", Json::Bool(ready_removed)),
                    ]),
                ),
            ]),
        );
        0
    }
}

#[cfg(test)]
#[path = "windows_lock_tests.rs"]
mod tests;
