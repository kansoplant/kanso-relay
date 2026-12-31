//! Codex app-server seam, minimal extraction.
//!
//! Behaviour mirrors the allowlisted AgentWorkforce/relay seam
//! (loaded-thread observation, read-thread, send only into an
//! already-loaded thread, never spawn/steer/queue/auto-approve),
//! reimplemented over the public app-server JSON-RPC protocol so
//! Relaycast stays out of the build graph. The connection is the
//! frozen existing-session seam: `codex app-server proxy` joins the
//! already-running app-server for the exact home (the upstream
//! SystemRunner::proxy_in_home semantics). A fresh
//! `app-server --listen stdio://` server is never started — loaded
//! thread state belongs to the existing process, and a fresh server
//! would silently observe a different session. If no existing
//! server answers the proxy, the operation fails closed
//! (native_unavailable). The child environment is scrubbed: only an
//! allowlist is inherited, credential overrides are removed, and
//! BOTH CODEX_HOME and CODEX_SQLITE_HOME are pinned to the exact
//! configured home. `send_if_loaded` refuses before any turn/start
//! when the thread is not loaded; it never resumes/starts a thread.
//! The proxy child is owned by a guard that kills and reaps it on
//! every exit path, and all proxy reads share one hard deadline
//! below the daemon's spawn timeout, so a hung proxy fails closed
//! here instead of being orphaned when the daemon kills the helper.

use std::collections::VecDeque;
use std::io::{self, Read};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use crate::json::{parse, Json};
use crate::ws::WsClient;

/// Whole-operation budget for one helper invocation (handshake,
/// initialize and every request on this connection). It must stay
/// below the daemon's 30s spawn timeout so a silent or hung proxy
/// fails here, with the proxy child killed and reaped by this
/// process, instead of the daemon killing the helper and
/// orphaning the proxy grandchild.
const PROXY_TIMEOUT: Duration = Duration::from_secs(20);

pub struct AppServer {
    // Field order matters: the guard drops first, killing the
    // proxy so the reader thread sees EOF and exits.
    _child: ChildGuard,
    ws: WsClient<TimedReader, ChildStdin>,
    next_id: i64,
}

/// Owns the proxy child from spawn to reap. Dropping a bare
/// `Child` neither kills nor waits, so every early return in
/// `connect` (handshake refused, initialize error, ...) would
/// leak a live proxy process; the guard kills and waits on
/// every path, including panic unwind.
struct ChildGuard(Option<Child>);

impl ChildGuard {
    fn shutdown(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Pipe reads with a hard deadline. `ChildStdout` has no read
/// timeout, so a reader thread forwards chunks over a bounded
/// channel and reads fail with `TimedOut` once the deadline
/// passes, however silent the proxy is. The thread ends on EOF
/// (child killed/exited) or when this reader is dropped.
struct TimedReader {
    chunks: Receiver<io::Result<Vec<u8>>>,
    buffered: VecDeque<u8>,
    deadline: Instant,
}

impl TimedReader {
    fn new(mut source: impl Read + Send + 'static, deadline: Instant) -> Self {
        // Bounded: a flooding proxy cannot grow memory without
        // limit while the consumer is stalled.
        let (sender, chunks) = sync_channel::<io::Result<Vec<u8>>>(64);
        std::thread::spawn(move || loop {
            let mut buf = vec![0u8; 8192];
            match source.read(&mut buf) {
                Ok(0) => break,
                Ok(read) => {
                    buf.truncate(read);
                    if sender.send(Ok(buf)).is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = sender.send(Err(e));
                    break;
                }
            }
        });
        Self { chunks, buffered: VecDeque::new(), deadline }
    }
}

impl Read for TimedReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        while self.buffered.is_empty() {
            let remaining = self
                .deadline
                .checked_duration_since(Instant::now())
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::TimedOut,
                        "app-server proxy timeout",
                    )
                })?;
            match self.chunks.recv_timeout(remaining) {
                Ok(Ok(chunk)) => self.buffered.extend(chunk),
                Ok(Err(e)) => return Err(e),
                // Sender dropped: proxy stdout closed (EOF).
                Err(RecvTimeoutError::Disconnected) => return Ok(0),
                Err(RecvTimeoutError::Timeout) => {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "app-server proxy timeout",
                    ));
                }
            }
        }
        let read = out.len().min(self.buffered.len());
        for slot in &mut out[..read] {
            *slot = self.buffered.pop_front().expect("buffered non-empty");
        }
        Ok(read)
    }
}

/// Credential overrides that must never reach the Codex child:
/// they would silently switch the account away from the home login.
pub const CREDENTIAL_OVERRIDES: [&str; 3] = [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "CODEX_ACCESS_TOKEN",
];

/// Environment names inherited by the proxy child. Everything else
/// is dropped (env_clear), so ambient overrides cannot leak in.
const ENV_ALLOWLIST: [&str; 12] = [
    "PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE",
    "HOME", "LANG", "LC_ALL", "COMSPEC", "PATHEXT", "NUMBER_OF_PROCESSORS",
];

/// Exact argv for the existing-session connection. There is no
/// fresh-server mode: `--listen` must never appear here.
pub fn proxy_args() -> [&'static str; 2] {
    ["app-server", "proxy"]
}

/// Scrubbed child environment for the exact home: allowlisted
/// inheritance only, credential overrides removed, both home
/// bindings pinned to the same configured home.
pub fn scrubbed_env(
    parent: &[(String, String)],
    codex_home: &str,
) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = parent
        .iter()
        .filter(|(name, _)| {
            ENV_ALLOWLIST.contains(&name.as_str())
                && !CREDENTIAL_OVERRIDES.contains(&name.as_str())
        })
        .cloned()
        .collect();
    env.push(("CODEX_HOME".to_string(), codex_home.to_string()));
    env.push(("CODEX_SQLITE_HOME".to_string(), codex_home.to_string()));
    env
}

impl AppServer {
    pub fn connect(codex_bin: &str, codex_home: &str, cwd: &str) -> Result<Self, String> {
        let parent: Vec<(String, String)> = std::env::vars().collect();
        let mut command = Command::new(codex_bin);
        command
            .args(proxy_args())
            .current_dir(cwd)
            .env_clear()
            .envs(scrubbed_env(&parent, codex_home))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = command
            .spawn()
            .map_err(|e| format!("spawn codex app-server proxy: {e}"))?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        // From here the guard owns the child: any `?` below kills
        // and reaps the proxy instead of leaking it.
        let child = ChildGuard(Some(child));
        let stdin = stdin.ok_or("app-server stdin closed")?;
        let stdout = stdout.ok_or("app-server stdout closed")?;
        // The proxy tunnels raw bytes: speak WebSocket through it,
        // never newline JSON (that is only the stdio:// transport).
        let reader = TimedReader::new(stdout, Instant::now() + PROXY_TIMEOUT);
        let ws = WsClient::connect(reader, stdin)?;
        let mut server = AppServer { _child: child, ws, next_id: 1 };
        server.request(
            "initialize",
            Json::obj(vec![(
                "clientInfo",
                Json::obj(vec![
                    ("name", Json::string("kanso-native-helper")),
                    ("version", Json::string(env!("CARGO_PKG_VERSION"))),
                ]),
            )]),
        )?;
        server.notify("initialized", Json::obj(vec![]))?;
        Ok(server)
    }

    fn send_line(&mut self, value: &Json) -> Result<(), String> {
        self.ws.send_text(&value.to_string_compact())
    }

    fn notify(&mut self, method: &str, params: Json) -> Result<(), String> {
        self.send_line(&Json::obj(vec![
            ("method", Json::string(method)),
            ("params", params),
        ]))
    }

    pub fn request(&mut self, method: &str, params: Json) -> Result<Json, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.send_line(&Json::obj(vec![
            ("id", Json::Num(id as f64)),
            ("method", Json::string(method)),
            ("params", params),
        ]))?;
        let result = loop {
            let line = match self.ws.recv_text() {
                Ok(line) => line,
                Err(e) => break Err(e),
            };
            let Ok(message) = parse(line.trim()) else { continue };
            // Notifications and other ids are observation noise here;
            // only the matching response settles this request.
            if message.get("id") != Some(&Json::Num(id as f64)) {
                continue;
            }
            if let Some(error) = message.get("error") {
                break Err(format!(
                    "app-server {method} error: {}",
                    error.to_string_compact()
                ));
            }
            break Ok(message.get("result").cloned().unwrap_or(Json::Null));
        };
        result
    }

    pub fn loaded_threads(&mut self) -> Result<Vec<String>, String> {
        let result = self.request("thread/loaded/list", Json::obj(vec![]))?;
        let mut ids = Vec::new();
        collect_thread_ids(&result, &mut ids);
        Ok(ids)
    }

    pub fn read_thread(&mut self, thread_id: &str) -> Result<Json, String> {
        self.request(
            "thread/read",
            Json::obj(vec![
                ("threadId", Json::string(thread_id)),
                ("includeTurns", Json::Bool(false)),
            ]),
        )
    }

    /// Send only into an already-loaded thread. Refusal is proven
    /// not submitted: no turn/start is issued on the refuse path.
    pub fn send_if_loaded(
        &mut self,
        thread_id: &str,
        text: &str,
    ) -> Result<Json, SendRefusal> {
        let loaded = self.loaded_threads().map_err(SendRefusal::Ambiguous)?;
        if !loaded.iter().any(|id| id == thread_id) {
            return Err(SendRefusal::NotLoaded);
        }
        // Hide::Never equivalent: the turn is a plain visible user
        // turn; no hidden/steer/queue options exist on this surface.
        self.request(
            "turn/start",
            Json::obj(vec![
                ("threadId", Json::string(thread_id)),
                (
                    "input",
                    Json::Arr(vec![Json::obj(vec![
                        ("type", Json::string("text")),
                        ("text", Json::string(text)),
                    ])]),
                ),
            ]),
        )
        .map_err(SendRefusal::Ambiguous)
    }
}

#[derive(Debug)]
pub enum SendRefusal {
    /// Thread not loaded: proven not submitted, safe to defer.
    NotLoaded,
    /// Anything after the loaded check: outcome may be unknown.
    Ambiguous(String),
}

fn collect_thread_ids(value: &Json, out: &mut Vec<String>) {
    match value {
        Json::Str(s) => out.push(s.clone()),
        Json::Arr(items) => items.iter().for_each(|i| collect_thread_ids(i, out)),
        Json::Obj(map) => {
            if let Some(id) = map.get("id").and_then(Json::as_str) {
                out.push(id.to_string());
            }
            for (key, item) in map {
                if key != "id" {
                    collect_thread_ids(item, out);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_only_never_fresh_server() {
        assert_eq!(proxy_args(), ["app-server", "proxy"]);
        assert!(!proxy_args().contains(&"--listen"));
    }

    #[test]
    fn env_scrubbed_both_homes() {
        let parent = vec![
            ("PATH".to_string(), "/bin".to_string()),
            ("OPENAI_API_KEY".to_string(), "x".to_string()),
            ("CODEX_ACCESS_TOKEN".to_string(), "y".to_string()),
            ("CODEX_HOME".to_string(), "/wrong".to_string()),
            ("CODEX_SQLITE_HOME".to_string(), "/also-wrong".to_string()),
            ("RANDOM_SECRET".to_string(), "z".to_string()),
        ];
        let env = scrubbed_env(&parent, "/home/.codex-2");
        let get = |name: &str| {
            env.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
        };
        assert_eq!(get("CODEX_HOME"), Some("/home/.codex-2"));
        assert_eq!(get("CODEX_SQLITE_HOME"), Some("/home/.codex-2"));
        assert_eq!(get("OPENAI_API_KEY"), None);
        assert_eq!(get("CODEX_ACCESS_TOKEN"), None);
        assert_eq!(get("RANDOM_SECRET"), None);
        assert_eq!(get("PATH"), Some("/bin"));
    }

    #[test]
    fn timed_reader_delivers_then_times_out_on_silence() {
        // Source yields two bytes, then stays open and silent.
        struct Trickle {
            sent: bool,
            gate: std::sync::mpsc::Receiver<()>,
        }
        impl Read for Trickle {
            fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
                if !self.sent {
                    self.sent = true;
                    out[..2].copy_from_slice(b"hi");
                    return Ok(2);
                }
                let _ = self.gate.recv();
                Ok(0)
            }
        }
        let (_hold, gate) = std::sync::mpsc::channel::<()>();
        let deadline = Instant::now() + Duration::from_millis(300);
        let mut reader =
            TimedReader::new(Trickle { sent: false, gate }, deadline);
        let mut buf = [0u8; 2];
        reader.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"hi");
        let started = Instant::now();
        let err = reader.read(&mut buf).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn child_guard_kills_and_reaps_on_drop() {
        let child = Command::new("sh")
            .args(["-c", "sleep 60"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        let started = Instant::now();
        drop(ChildGuard(Some(child)));
        assert!(started.elapsed() < Duration::from_secs(5));
        // Reaped, not a zombie: /proc entry is gone.
        assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());
    }
}
