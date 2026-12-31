//! Codex app-server seam, minimal extraction.
//!
//! Behaviour mirrors the allowlisted AgentWorkforce/relay seam
//! (loaded-thread observation, read-thread, send only into an
//! already-loaded thread, never spawn/steer/queue/auto-approve),
//! reimplemented over the public app-server JSON-RPC stdio protocol
//! so Relaycast stays out of the build graph. One helper invocation
//! opens one app-server connection for the exact CODEX_HOME, performs
//! exactly the requested operation, and exits. `send_if_loaded`
//! refuses before any turn/start when the thread is not loaded in
//! that home; it never resumes or starts a thread to make it loaded.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};

use crate::json::{parse, Json};

pub struct AppServer {
    child: Child,
    next_id: i64,
}

impl AppServer {
    pub fn connect(codex_bin: &str, codex_home: &str, cwd: &str) -> Result<Self, String> {
        let mut child = Command::new(codex_bin)
            .args(["app-server", "--listen", "stdio://"])
            .current_dir(cwd)
            .env("CODEX_HOME", codex_home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("spawn codex app-server: {e}"))?;
        let mut server = AppServer { child, next_id: 1 };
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
        let stdin = self.child.stdin.as_mut().ok_or("app-server stdin closed")?;
        writeln!(stdin, "{}", value.to_string_compact())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("write app-server: {e}"))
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
        let stdout = self.child.stdout.take().ok_or("app-server stdout closed")?;
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let result = loop {
            line.clear();
            let read = reader
                .read_line(&mut line)
                .map_err(|e| format!("read app-server: {e}"))?;
            if read == 0 {
                break Err("app-server closed before responding".to_string());
            }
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
        self.child.stdout = Some(reader.into_inner());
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

impl Drop for AppServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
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
