//! Tests for `windows_lock`: inbox scan/dispatch and the serve
//! loop over a real socket pair (stdin EOF channel) plus the
//! file inbox, mirroring the JS real-pipe regression.

use super::*;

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
    let mut out: Vec<u8> = Vec::new();
    let code = lock_hold(
        dir.join("lock").to_str().unwrap(),
        ready.to_str().unwrap(),
        std::io::Cursor::new(Vec::new()),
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
#[test]
fn mutation_dispatch_consumes_request_and_writes_response() {
    let dir = std::env::temp_dir()
        .join(format!("kanso-mutation-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let ready = dir.join("lock.ready-x");
    let id = "0123456789abcdef";
    let req = dir.join(format!("lock.ready-x.req-{id}"));
    let res = dir.join(format!("lock.ready-x.res-{id}"));
    // Non-mutating op refused inside the holder.
    std::fs::write(&req, "{\"op\":\"inspectByHandle\",\"path\":\"x\"}")
        .unwrap();
    // Inbox scan finds only the published request sibling:
    // staging/response/foreign siblings are never dispatched.
    std::fs::write(dir.join(format!("lock.ready-x.tmp-{id}")), "{}").unwrap();
    std::fs::write(dir.join("other.req-0123456789abcdef"), "{}").unwrap();
    std::fs::write(dir.join("lock.ready-x.req-short"), "{}").unwrap();
    let found = inbox_requests(ready.to_str().unwrap());
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].0, req.to_string_lossy());
    assert_eq!(found[0].1, res.to_string_lossy());
    handle_mutation(&found[0].0, &found[0].1);
    assert!(!req.exists(), "request consumed, never replayable");
    let body = std::fs::read_to_string(&res).unwrap();
    assert!(body.contains("opNotMutating"), "{body}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn serve_dispatches_inbox_then_release_file_exits() {
    use std::io::BufReader;
    use std::os::unix::net::UnixStream;
    let dir = std::env::temp_dir()
        .join(format!("kanso-serve-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let ready = dir.join("lock.ready-y");
    let id = "fedcba9876543210";
    let req = dir.join(format!("lock.ready-y.req-{id}"));
    let res = dir.join(format!("lock.ready-y.res-{id}"));
    std::fs::write(&req, "{\"op\":\"inspectByHandle\",\"path\":\"x\"}")
        .unwrap();
    let (parent, holder) = UnixStream::pair().unwrap();
    let ready_str = ready.to_str().unwrap().to_string();
    let serve_thread = std::thread::spawn(move || {
        serve(BufReader::new(holder), &ready_str);
    });
    // Mutation answered while stdin stays open and silent.
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_secs(5);
    while !res.exists() {
        assert!(std::time::Instant::now() < deadline, "no response");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(!req.exists(), "request consumed");
    assert!(std::fs::read_to_string(&res)
        .unwrap()
        .contains("opNotMutating"));
    // Release sibling ends serve without stdin EOF.
    std::fs::write(dir.join("lock.ready-y.release"), "release\n").unwrap();
    serve_thread.join().unwrap();
    drop(parent);
    let _ = std::fs::remove_dir_all(&dir);
}
