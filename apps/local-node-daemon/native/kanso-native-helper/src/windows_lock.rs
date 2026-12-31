//! Persistent single-writer lock holder. Unlike the one-shot ops,
//! `lockHold` keeps the process alive holding LockFileEx until the
//! parent closes stdin (EOF) or sends a `release` line; the OS
//! also releases the lock if this process dies, so no stale lock
//! file is ever deleted by hand. The ready file is the sync point:
//! the parent waits for it instead of guessing from process state.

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

/// Returns the process exit code: 0 after a clean release, nonzero
/// when the lock was never held.
pub fn lock_hold(
    path: &str,
    ready_path: &str,
    stdin: &mut impl BufRead,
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
        stdin: &mut impl BufRead,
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
        // Block until release line or EOF. Parent death closes the
        // pipe, so EOF is the crash-release path; process death
        // releases via the OS regardless.
        let mut line = String::new();
        loop {
            line.clear();
            match stdin.read_line(&mut line) {
                Ok(0) => break, // EOF
                Ok(_) if line.trim() == "release" => break,
                Ok(_) => continue,
                Err(_) => break,
            }
        }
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
mod tests {
    use super::*;

    #[test]
    fn ready_path_must_differ_from_lock_path() {
        assert!(same_path_loose("C:\\State\\lock", "c:/state/lock"));
        assert!(same_path_loose("C:\\State\\lock\\", "C:\\State\\lock"));
        assert!(!same_path_loose("C:\\State\\lock", "C:\\State\\lock.ready"));
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_lock_hold_fails_closed_with_ready_file() {
        let dir = std::env::temp_dir().join(format!("kanso-lock-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ready = dir.join("ready.json");
        let mut stdin: &[u8] = b"";
        let mut out: Vec<u8> = Vec::new();
        let code = lock_hold(
            dir.join("lock").to_str().unwrap(),
            ready.to_str().unwrap(),
            &mut stdin,
            &mut out,
        );
        assert_eq!(code, 1);
        assert_eq!(
            std::fs::read_to_string(&ready).unwrap(),
            "{\"locked\":false,\"errno\":0}"
        );
        assert!(String::from_utf8(out).unwrap().contains("native_unavailable"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
