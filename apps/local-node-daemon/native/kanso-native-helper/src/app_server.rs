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
//! every exit path, and all proxy reads and writes share one hard deadline
//! below the daemon's spawn timeout, so a hung proxy fails closed
//! here instead of being orphaned when the daemon kills the helper.

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::json::{parse, Json};
use crate::proxy_io::{ChildGuard, TimedReader, TimedWriter};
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
    ws: WsClient<TimedReader, TimedWriter>,
    next_id: i64,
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
        let deadline = Instant::now() + PROXY_TIMEOUT;
        let reader = TimedReader::new(stdout, deadline);
        let writer = TimedWriter::new(stdin, deadline);
        let ws = WsClient::connect(reader, writer)?;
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

}
