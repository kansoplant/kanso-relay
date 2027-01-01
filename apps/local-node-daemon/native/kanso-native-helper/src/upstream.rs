//! Direct upstream reuse (ADR-0047): the ONLY module that names
//! `agent_relay_node` symbols, and only the allowlisted ones
//! (contract.mjs SEAM_ALLOWLIST). Everything else in this helper
//! is KANSO-owned (facade protocol, rollout trailer/hash chain,
//! Windows durability). No upstream client, fleet, plugin,
//! telemetry, steer, queue or spawn surface is named here; a
//! source-scan test forbids those module paths in helper source.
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
//! - Send deadline: the JS final gate + permit consumption ran
//!   immediately before spawn; the request carries validUntilMs.
//!   An expired/too-close deadline refuses before connecting.
//!   Timeout is min(20s, remaining/2) with a 1s floor; the
//!   upstream start_turn then gets a fresh timeout of its own.
//! - Outcome mapping is exact: Ok(true) submitted, Ok(false)
//!   thread-not-loaded (proven not submitted), TurnError::Refused
//!   proven not submitted, TurnError::InDoubt ambiguous (never
//!   resend). The upstream internal receipt is not public, so
//!   KANSO's trailer + rollout hash chain stays authoritative,
//!   corroborated by RolloutSummary::turn_for(correlationId).
//! - read_one exposes no model/policy; the facade reports null
//!   and preflight blocks honestly instead of inventing values.
//!
//! NOTE: this machine has no Rust toolchain, so this module is
//! syntax-reviewed but UNCOMPILED. Windows qualification builds
//! it, generates Cargo.lock, and records `cargo tree` plus the
//! licence inventory; any signature drift at the pin is fixed
//! here, in this one module, before qualification proceeds.

use std::path::{Path, PathBuf};
use std::time::Duration;

use agent_relay_node::relay::codex::app_server::{
    send_if_loaded, try_loaded_threads, Hide, TurnError,
};
use agent_relay_node::relay::codex::processes::{
    app_server_login_problem, is_trusted_codex, process_sessions,
    running_app_server_in, thread_is_live,
};
use agent_relay_node::relay::codex::rollout::RolloutSummary;
use agent_relay_node::relay::codex::runner::{
    CodexRunner, ProxyStream, SystemRunner,
};
use agent_relay_node::relay::codex::threads::read_one;
use agent_relay_node::relay::codex::CodexConfig;
use agent_relay_node::relay::peer::current_uid;
use agent_relay_node::relay::process::{ProcessTable, SystemProcesses};

/// Observation budget for loaded/read calls on one connection.
const OBSERVE_TIMEOUT: Duration = Duration::from_secs(20);
/// Send budget cap; the final-gate deadline may only shorten it.
const SEND_TIMEOUT_MS: i64 = 20_000;
/// A send whose computed timeout is under this floor never starts.
const SEND_TIMEOUT_FLOOR_MS: i64 = 1_000;

/// Credential overrides that must never reach the proxy child:
/// they would silently switch the account away from the home.
const CREDENTIAL_OVERRIDES: [&str; 3] = [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "CODEX_ACCESS_TOKEN",
];

/// Environment names kept when scrubbing this process's env.
/// Everything else is removed, so ambient overrides and secrets
/// cannot leak into the upstream proxy child.
const ENV_ALLOWLIST: [&str; 12] = [
    "PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE",
    "HOME", "LANG", "LC_ALL", "COMSPEC", "PATHEXT",
    "NUMBER_OF_PROCESSORS",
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
        CodexConfig {
            executable: PathBuf::from(&self.executable),
            home: PathBuf::from(&self.home),
            sqlite_home: PathBuf::from(&self.home),
        }
    }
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
    std::env::set_var("CODEX_HOME", home);
    std::env::set_var("CODEX_SQLITE_HOME", home);
}

/// Connect to the existing session for the exact home. Failure
/// here is before any send: proven not submitted.
fn connect(cfg: &FacadeConfig) -> Result<ProxyStream, String> {
    scrub_own_env(&cfg.home);
    SystemRunner::proxy_in_account(
        Path::new(&cfg.executable),
        Path::new(&cfg.home),
        Path::new(&cfg.home),
    )
    .map_err(|e| format!("proxy connect: {e}"))
}

/// Loaded thread ids in the existing session (observation only).
pub fn loaded_threads(cfg: &FacadeConfig) -> Result<Vec<String>, String> {
    let mut stream = connect(cfg)?;
    try_loaded_threads(&mut stream, &cfg.upstream(), OBSERVE_TIMEOUT)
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
    let thread = read_one(&cfg.upstream(), thread_id)
        .map_err(|e| format!("read thread: {e}"))?;
    Ok(thread.map(|t| ThreadFacts {
        id: t.id,
        cwd: t.cwd.map(|p| p.to_string_lossy().into_owned()),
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

/// Send timeout for a final-gate deadline, or None when the
/// deadline is missing/expired/too close (pure, tested; mirrors
/// send-deadline.mjs on the JS side).
pub fn send_timeout_ms(valid_until_ms: i64, now_ms: i64) -> Option<i64> {
    let timeout = SEND_TIMEOUT_MS.min((valid_until_ms - now_ms) / 2);
    (timeout >= SEND_TIMEOUT_FLOOR_MS).then_some(timeout)
}

/// One send into an already-loaded thread, Hide::Never, under
/// the final-gate deadline. `message_id` is the correlation id,
/// so turn_for(correlationId) finds exactly this turn later.
pub fn send(
    cfg: &FacadeConfig,
    thread_id: &str,
    message_id: &str,
    text: &str,
    valid_until_ms: i64,
    now_ms: i64,
) -> SendOutcome {
    // Deadline first, before any proxy connection exists.
    let Some(timeout_ms) = send_timeout_ms(valid_until_ms, now_ms)
    else {
        return SendOutcome::PermitExpired;
    };
    let mut stream = match connect(cfg) {
        Ok(stream) => stream,
        Err(_) => return SendOutcome::Unavailable,
    };
    let timeout = Duration::from_millis(timeout_ms as u64);
    match send_if_loaded(
        &mut stream,
        &cfg.upstream(),
        thread_id,
        message_id,
        text,
        Hide::Never,
        timeout,
    ) {
        Ok(true) => SendOutcome::Submitted,
        Ok(false) => SendOutcome::NotLoaded,
        Err(TurnError::Refused(_)) => SendOutcome::Refused,
        Err(TurnError::InDoubt(_)) => SendOutcome::Ambiguous,
        // Unknown error shape after a possible submit: ambiguous.
        Err(_) => SendOutcome::Ambiguous,
    }
}

/// Upstream rollout summary must at least load; KANSO's own
/// state/hash chain remains authoritative for idle/receipt.
/// (idle()/recorded() alone are never used as proof.)
pub fn rollout_summary_loads(path: &str) -> bool {
    RolloutSummary::load(Path::new(path)).is_ok()
}

/// Upstream turn id recorded for this correlation/message id,
/// corroborating the KANSO trailer + hash-chain receipt.
pub fn turn_for(path: &str, message_id: &str) -> Option<String> {
    let summary = RolloutSummary::load(Path::new(path)).ok()?;
    summary
        .turn_for(message_id)
        .map(|turn| turn.to_string())
        .filter(|turn| !turn.is_empty())
}

/// Process observation composed from upstream process facts.
/// `env_observed` is Some only on a real observation of both
/// pinned homes with no credential override in the command-line
/// environment; otherwise None and provenance stays unknown.
pub struct ProcessObservation {
    pub env_observed: Option<Vec<(String, String)>>,
}

fn basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn same_basename(a: &str, b: &str) -> bool {
    basename(a).eq_ignore_ascii_case(basename(b))
}

/// Extract KEY=VALUE environment assignments from a command
/// line (pure, tested). Only the home/credential names the
/// facade cares about are returned; values with spaces simply
/// do not parse, which keeps provenance unknown — honest.
fn command_line_env(command_line: &str) -> Vec<(String, String)> {
    const NAMES: [&str; 5] = [
        "CODEX_HOME",
        "CODEX_SQLITE_HOME",
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "CODEX_ACCESS_TOKEN",
    ];
    command_line
        .split_whitespace()
        .filter_map(|token| {
            let token = token.trim_matches('"');
            let (name, value) = token.split_once('=')?;
            NAMES.contains(&name)
                .then(|| (name.to_string(), value.to_string()))
        })
        .collect()
}

/// Verify the exact app-server process: upstream session table
/// (pid, uid, live thread, running server for this home,
/// trusted executable, no login problem) composed with the
/// KANSO-observed Windows image name. Any disagreement refuses.
pub fn verify_process(
    cfg: &FacadeConfig,
    pid: u32,
    thread_id: &str,
    windows_executable: &str,
) -> Result<ProcessObservation, String> {
    scrub_own_env(&cfg.home);
    let config = cfg.upstream();
    let table = SystemProcesses;
    let sessions = process_sessions(&table, &config);
    let session = sessions
        .iter()
        .find(|s| s.pid == pid)
        .ok_or("process not in upstream session table")?;
    if session.uid != current_uid() {
        return Err("process uid mismatch".to_string());
    }
    if !thread_is_live(&sessions, thread_id) {
        return Err("thread not live in upstream sessions".to_string());
    }
    if running_app_server_in(&sessions, Path::new(&cfg.home))
        != Some(pid)
    {
        return Err("no running app-server for home at pid".to_string());
    }
    if app_server_login_problem(&config).is_some() {
        return Err("app-server login problem".to_string());
    }
    if !is_trusted_codex(Path::new(&session.executable))
        || !same_basename(&session.executable, &cfg.executable)
        || !same_basename(&session.executable, windows_executable)
    {
        return Err("untrusted or mismatched executable".to_string());
    }
    // Env provenance only on real observation: both homes exact
    // in the command-line environment, no credential override.
    let env = command_line_env(&session.command_line);
    let get = |name: &str| {
        env.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    };
    let env_observed = if get("CODEX_HOME") == Some(cfg.home.as_str())
        && get("CODEX_SQLITE_HOME") == Some(cfg.home.as_str())
        && CREDENTIAL_OVERRIDES.iter().all(|name| get(name).is_none())
    {
        Some(vec![
            ("CODEX_HOME".to_string(), cfg.home.clone()),
            ("CODEX_SQLITE_HOME".to_string(), cfg.home.clone()),
        ])
    } else {
        None
    };
    Ok(ProcessObservation { env_observed })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deadline_timeout_halves_and_floors() {
        // Cap at 20s; half the remaining window otherwise.
        assert_eq!(send_timeout_ms(1_000_000, 0), Some(20_000));
        assert_eq!(send_timeout_ms(10_000, 0), Some(5_000));
        // Under the 1s floor, expired, or inverted: refuse.
        assert_eq!(send_timeout_ms(1_999, 0), None);
        assert_eq!(send_timeout_ms(2_000, 0), Some(1_000));
        assert_eq!(send_timeout_ms(0, 0), None);
        assert_eq!(send_timeout_ms(0, 5_000), None);
    }

    #[test]
    fn env_allowlist_drops_credentials_and_ambient() {
        assert!(env_name_kept("PATH"));
        assert!(env_name_kept("SystemRoot"));
        assert!(!env_name_kept("OPENAI_API_KEY"));
        assert!(!env_name_kept("CODEX_ACCESS_TOKEN"));
        assert!(!env_name_kept("CODEX_HOME")); // pinned, not inherited
        assert!(!env_name_kept("RANDOM_SECRET"));
    }

    #[test]
    fn command_line_env_extracts_only_known_names() {
        let env = command_line_env(
            "codex app-server CODEX_HOME=C:\\homes\\.codex-2 \
             CODEX_SQLITE_HOME=C:\\homes\\.codex-2 OTHER=x",
        );
        assert_eq!(env.len(), 2);
        assert_eq!(env[0].1, "C:\\homes\\.codex-2");
        assert!(command_line_env("codex app-server").is_empty());
    }

    #[test]
    fn basename_agreement_is_case_insensitive() {
        assert!(same_basename("C:\\tools\\Codex.EXE", "codex.exe"));
        assert!(!same_basename("C:\\tools\\other.exe", "codex.exe"));
    }
}
