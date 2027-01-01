//! Direct upstream reuse (ADR-0047): the ONLY module that names
//! `agent_relay_node` symbols, and only the allowlisted ones
//! (contract.mjs SEAM_ALLOWLIST). Everything else in this helper
//! is KANSO-owned (facade protocol, send gate, rollout trailer/
//! hash chain, Windows durability). No upstream client, fleet,
//! plugin, telemetry, steer, queue or spawn surface is named
//! here; a source-scan test forbids those module paths.
//!
//! Boundary rules this facade enforces around the upstream calls:
//! - Existing session only: the proxy joins the already-running
//!   app-server for the exact home; a fresh server is never
//!   started and a thread is never spawned/resumed to force it
//!   loaded. Sends go through `send_if_loaded` with Hide::Never.
//! - The upstream proxy inherits this process's environment
//!   (minus secrets) and runs in a temp cwd, so this helper
//!   scrubs its OWN environment to an allowlist with both Codex
//!   homes pinned before connecting. Credential overrides can
//!   therefore never switch the account away from the home login.
//! - Send deadline: JS ran its final gate + permit consumption
//!   immediately before spawn and pinned `validUntilMs` =
//!   min(permission, Pool lease). This helper is one-shot with
//!   no channel for a later revocation, so it enforces that
//!   absolute deadline at the turn/start write itself
//!   (`send_gate::TurnStartGate` wraps the proxy stream):
//!   refusal there forwards zero turn bytes (proven not
//!   submitted), a failure after forwarding began is ambiguous.
//!   A revocation that shortens validity after spawn cannot be
//!   observed by this process and is NOT claimed closed.
//! - Outcome mapping is exact: Ok(true) submitted, Ok(false)
//!   with no turn frame forwarded proven not submitted,
//!   TurnError::Refused proven not submitted, InDoubt ambiguous
//!   (never resend). The upstream internal receipt is not
//!   public, so KANSO's trailer + rollout hash chain stays
//!   authoritative, corroborated by RolloutSummary::turn_for.
//! - read_one exposes no model/policy; the facade reports null
//!   and preflight blocks honestly instead of inventing values.
//! - Process env provenance comes from the target process's
//!   actual environment as the upstream ProcessTable reads it
//!   (PEB on Windows), bound to pid/start/image/home/thread.
//!   Unreadable or non-matching env stays unknown; argument
//!   strings are never parsed as environment.

use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use agent_relay_node::relay::codex::app_server::{
    send_if_loaded, try_loaded_threads, Hide, TurnError,
};
use agent_relay_node::relay::codex::processes::{
    app_server_login_problem, process_sessions, running_app_server_in,
};
use agent_relay_node::relay::codex::rollout::RolloutSummary;
use agent_relay_node::relay::codex::runner::{
    CodexRunner, ProxyStream, SystemRunner,
};
use agent_relay_node::relay::codex::threads::read_one;
use agent_relay_node::relay::codex::CodexConfig;
use agent_relay_node::relay::peer::current_uid;
use agent_relay_node::relay::process::{ProcessTable, SystemProcesses};

use crate::process_facts::{
    canonical_eq, env_facts, filetime_hex_to_micros,
    CREDENTIAL_OVERRIDES,
};
use crate::send_gate::{remaining_timeout_ms, TurnStartGate};

/// Observation budget for loaded/read calls on one connection.
const OBSERVE_TIMEOUT: Duration = Duration::from_secs(20);

/// Environment names kept when scrubbing this process's env.
/// Narrow spawn grant: PATH is never inherited (rebuilt
/// deterministically from SystemRoot in `scrub_own_env`), and
/// locale/processor ambient variables do not ride along.
const ENV_ALLOWLIST: [&str; 8] = [
    "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE",
    "HOME", "COMSPEC", "PATHEXT",
];

/// Facade inputs the JS transport pins per request. The Codex
/// executable is always the configured absolute path; there is
/// no PATH lookup and no default.
pub struct FacadeConfig {
    pub executable: String,
    pub home: String,
}

impl FacadeConfig {
    fn upstream(&self) -> CodexConfig {
        let home = PathBuf::from(&self.home);
        CodexConfig {
            ipc_socket: home.join("ipc").join("ipc.sock"),
            sqlite_home: home.clone(),
            executable: Some(PathBuf::from(&self.executable)),
            home,
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Pure allowlist filter (tested); `scrub_own_env` applies it.
fn env_name_kept(name: &str) -> bool {
    ENV_ALLOWLIST.contains(&name)
        && !CREDENTIAL_OVERRIDES.contains(&name)
}

/// Scrub THIS process's environment before connecting: the
/// upstream proxy inherits it, so the allowlist + pinned homes
/// must be true of this process, not just of a child we spawn.
/// One-shot helper: mutating our own env has no other consumer.
fn scrub_own_env(home: &str) {
    let names: Vec<std::ffi::OsString> =
        std::env::vars_os().map(|(name, _)| name).collect();
    for name in names {
        if !env_name_kept(&name.to_string_lossy()) {
            std::env::remove_var(&name);
        }
    }
    // Deterministic system PATH only: an inherited PATH entry
    // must never choose a proxy child binary or DLL.
    if let Some(root) = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .filter(|root| !root.is_empty())
    {
        let root = root.to_string_lossy();
        std::env::set_var("PATH", format!("{root}\\System32;{root}"));
    }
    std::env::set_var("CODEX_HOME", home);
    std::env::set_var("CODEX_SQLITE_HOME", home);
}

/// Connect to the existing session for the exact home. Failure
/// here is before any send: proven not submitted.
fn connect(cfg: &FacadeConfig) -> io::Result<Box<dyn ProxyStream>> {
    scrub_own_env(&cfg.home);
    SystemRunner.proxy_in_account(
        Path::new(&cfg.executable),
        Path::new(&cfg.home),
        Path::new(&cfg.home),
    )
}

/// Loaded thread ids in the existing session (observation only).
pub fn loaded_threads(cfg: &FacadeConfig) -> Result<Vec<String>, String> {
    let mut stream = connect(cfg).map_err(|e| e.to_string())?;
    try_loaded_threads(stream.as_mut(), OBSERVE_TIMEOUT)
        .map(|ids| ids.into_iter().collect())
        .map_err(|e| format!("loaded threads: {e}"))
}

/// Observed thread facts. Model/policy are deliberately absent:
/// read_one does not expose them and the facade reports null.
pub struct ThreadFacts {
    pub id: String,
    pub cwd: Option<String>,
}

pub fn read_thread(
    cfg: &FacadeConfig,
    thread_id: &str,
) -> Result<Option<ThreadFacts>, String> {
    scrub_own_env(&cfg.home);
    Ok(read_one(&cfg.upstream(), thread_id).map(|thread| ThreadFacts {
        id: thread.id,
        cwd: thread.directory,
    }))
}

/// Exact send outcomes; see module docs for the mapping. Every
/// variant except Ambiguous is proven not submitted.
#[derive(Debug, PartialEq)]
pub enum SendOutcome {
    Submitted,
    NotLoaded,
    Refused,
    PermitExpired,
    Unavailable,
    Ambiguous,
}

/// Proxy stream wrapped in the final admission gate: every
/// write the upstream client makes passes the gate, which
/// re-reads the clock at the turn/start frame itself.
struct GatedStream {
    inner: Box<dyn ProxyStream>,
    gate: TurnStartGate,
}

impl ProxyStream for GatedStream {
    fn write_all(&mut self, bytes: &[u8], deadline: Instant) -> io::Result<()> {
        let Self { inner, gate } = self;
        gate.feed(bytes, &now_ms, &mut |chunk| {
            inner.write_all(chunk, deadline)
        })
    }
    fn read(&mut self, deadline: Instant) -> io::Result<Vec<u8>> {
        self.inner.read(deadline)
    }
    fn closed_reason(&mut self, deadline: Instant) -> Option<String> {
        self.inner.closed_reason(deadline)
    }
}

/// One send into an already-loaded thread, Hide::Never, under
/// the absolute final-gate deadline. `message_id` is the
/// correlation id, so turn_for(correlationId) finds exactly
/// this turn later. The timeout is recomputed after connect;
/// the gate then enforces the deadline again at the write, so
/// proxy startup and handshake time cannot outrun authority.
pub fn send(
    cfg: &FacadeConfig,
    thread_id: &str,
    message_id: &str,
    text: &str,
    valid_until_ms: i64,
) -> SendOutcome {
    if remaining_timeout_ms(valid_until_ms, now_ms()).is_none() {
        return SendOutcome::PermitExpired;
    }
    let stream = match connect(cfg) {
        Ok(stream) => stream,
        Err(_) => return SendOutcome::Unavailable,
    };
    // Renewed absolute-deadline check after proxy startup,
    // before the handshake begins.
    let Some(timeout_ms) = remaining_timeout_ms(valid_until_ms, now_ms())
    else {
        return SendOutcome::PermitExpired;
    };
    let mut gated = GatedStream {
        inner: stream,
        gate: TurnStartGate::new(valid_until_ms),
    };
    let result = send_if_loaded(
        &mut gated,
        thread_id,
        text,
        message_id,
        Hide::Never,
        Duration::from_millis(timeout_ms as u64),
    );
    if gated.gate.refused {
        return SendOutcome::PermitExpired;
    }
    match result {
        Ok(true) => SendOutcome::Submitted,
        // No turn frame forwarded: proven not submitted. If
        // forwarding began, the write failed part-way and the
        // host may hold a whole frame: ambiguous.
        Ok(false) if gated.gate.forwarded_turn_start => {
            SendOutcome::Ambiguous
        }
        Ok(false) if now_ms() >= valid_until_ms => {
            SendOutcome::PermitExpired
        }
        Ok(false) => SendOutcome::NotLoaded,
        Err(TurnError::Refused(_)) => SendOutcome::Refused,
        Err(TurnError::InDoubt(_)) => SendOutcome::Ambiguous,
    }
}

/// Upstream rollout summary must at least load; KANSO's own
/// state/hash chain remains authoritative for idle/receipt.
pub fn rollout_summary_loads(path: &str) -> bool {
    RolloutSummary::load(Path::new(path)).is_ok()
}

/// Upstream turn id recorded for this correlation/message id,
/// corroborating the KANSO trailer + hash-chain receipt.
pub fn turn_for(path: &str, message_id: &str) -> Option<String> {
    RolloutSummary::load(Path::new(path))
        .ok()?
        .turn_for(message_id)
        .map(str::to_string)
        .filter(|turn| !turn.is_empty())
}

/// Process observation. `env_observed` is Some only when the
/// target process's actual environment was read and both
/// pinned homes match exactly with no credential override;
/// otherwise None and provenance stays unknown.
pub struct ProcessObservation {
    pub env_observed: Option<Vec<(String, String)>>,
}

/// The implicit Codex home (`~/.codex`) a process without
/// CODEX_HOME runs in, for the upstream home comparisons.
fn implicit_home(cfg: &FacadeConfig) -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|home| !home.is_empty())
        .map(|home| PathBuf::from(home).join(".codex"))
        .unwrap_or_else(|| PathBuf::from(&cfg.home))
}

/// Verify the exact app-server process, binding pid, start,
/// image, home and thread in one observation: KANSO Windows
/// facts (pid + creation stamp + image) must name the same
/// process the upstream table sees (uid, start, kernel image,
/// trusted Codex, live session for this thread, app-server
/// daemon serving this home, no login problem), and the
/// process identity is re-read after the environment read so
/// a recycled pid cannot inherit the verdict.
pub fn verify_process(
    cfg: &FacadeConfig,
    pid: u32,
    thread_id: &str,
    windows_executable: &str,
    windows_start_time: &str,
) -> Result<ProcessObservation, String> {
    scrub_own_env(&cfg.home);
    let pid_i32 = i32::try_from(pid)
        .ok()
        .filter(|pid| *pid > 0)
        .ok_or("pid out of range")?;
    let table = SystemProcesses::default();
    let uid = current_uid();
    let expected_start = filetime_hex_to_micros(windows_start_time)
        .ok_or("windows start stamp unreadable")?;
    let process = table.process(pid_i32).ok_or("process not observed")?;
    if process.uid != uid || process.start != expected_start {
        return Err("process uid/start mismatch".to_string());
    }
    let executable = table
        .executable(pid_i32)
        .ok_or("process image not observed")?;
    if !table.is_trusted_codex(&executable)
        || !canonical_eq(&executable, Path::new(&cfg.executable))
        || !canonical_eq(&executable, Path::new(windows_executable))
    {
        return Err("untrusted or mismatched executable".to_string());
    }
    let thread = thread_id.to_lowercase();
    let sessions = process_sessions(&table, uid, &BTreeSet::from([thread]));
    if !sessions.iter().any(|session| {
        session.pid == pid_i32 && session.start == expected_start
    }) {
        return Err("thread not live in this process".to_string());
    }
    let home = Path::new(&cfg.home);
    let implicit = implicit_home(cfg);
    match running_app_server_in(&table, uid, home, &implicit) {
        Some(daemon) if canonical_eq(&daemon, &executable) => {}
        _ => return Err("no app-server daemon for home".to_string()),
    }
    if app_server_login_problem(&table, uid, home, &implicit).is_some() {
        return Err("app-server login problem".to_string());
    }
    // One actual-environment read of the target process.
    let command_line = table.command_line(pid_i32);
    let env_observed =
        env_facts(command_line.environment.as_deref(), &cfg.home);
    // Identity re-read: same pid, start, uid and image after
    // the environment read, or the verdict is void.
    let after = table.process(pid_i32).ok_or("process vanished")?;
    if after.uid != uid
        || after.start != expected_start
        || table.executable(pid_i32).as_deref() != Some(executable.as_path())
    {
        return Err("process identity changed during observation".to_string());
    }
    Ok(ProcessObservation { env_observed })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_allowlist_drops_credentials_and_ambient() {
        // PATH is rebuilt deterministically, never inherited.
        assert!(!env_name_kept("PATH"));
        assert!(!env_name_kept("LANG"));
        assert!(env_name_kept("SystemRoot"));
        assert!(!env_name_kept("OPENAI_API_KEY"));
        assert!(!env_name_kept("CODEX_HOME")); // pinned, not inherited
        assert!(!env_name_kept("RANDOM_SECRET"));
    }

}
