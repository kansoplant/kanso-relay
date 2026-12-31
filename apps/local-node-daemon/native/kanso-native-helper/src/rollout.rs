//! Rollout (session JSONL) observation, read-only and fail-closed.
//!
//! State: `idle` only on positive evidence — session binding plus an
//! authoritative terminal event (task_complete/turn_complete/
//! turn_aborted) after the last busy start, no approval/hidden
//! outstanding. agent_message (mid-turn commentary) never ends a
//! turn; empty/unknown-only/malformed/torn rollouts are not idle.
//!
//! Receipt: only the exact suffix after the pinned snapshot offset.
//! Prefix chain hash/sequence/offset must reproduce the snapshot;
//! every suffix event is hash-chained from observed raw bytes; the
//! matching user_message must carry the exact binding trailer as
//! suffix — never a substring match. Caller gets observed
//! offsets/sequences/hashes and observed payload text only.

use crate::json::{parse, Json};
use crate::sha256::digest;

#[derive(Debug, PartialEq)]
pub struct RolloutState {
    pub known: bool,
    pub idle: bool,
    pub hidden_waiting: bool,
    pub approval_pending: bool,
    pub torn_tail: bool,
    pub last_event: String,
    pub session_id: String,
    pub offset: usize,
    pub sequence: usize,
    pub tail_hash: String,
    pub event_complete: bool,
}

struct Event {
    start: usize,
    end: usize,
    sequence: usize,
    raw: String,
    value: Json,
}

fn events(text: &str) -> (Vec<Event>, bool) {
    let mut out = Vec::new();
    let mut torn = false;
    let mut start = 0usize;
    for (index, byte) in text.bytes().enumerate() {
        if byte == b'\n' {
            let raw = &text[start..index];
            if !raw.trim().is_empty() {
                match parse(raw) {
                    Ok(value) => out.push(Event {
                        start,
                        end: index + 1,
                        sequence: out.len() + 1,
                        raw: raw.to_string(),
                        value,
                    }),
                    Err(_) => torn = true,
                }
            }
            start = index + 1;
        }
    }
    if start < text.len() && !text[start..].trim().is_empty() {
        torn = true;
    }
    (out, torn)
}

fn chain_hash(prev_hash: &str, raw: &str) -> String {
    digest(format!("{prev_hash}\n{raw}").as_bytes())
}

pub fn genesis_hash() -> String {
    digest(b"")
}

fn event_kind(value: &Json) -> &str {
    if let Some(payload) = value.get("payload") {
        if let Some(kind) = payload.get("type").and_then(Json::as_str) {
            return kind;
        }
    }
    value.get("type").and_then(Json::as_str).unwrap_or("")
}

fn session_id(events: &[Event]) -> String {
    for event in events {
        if event_kind(&event.value) == "session_meta" {
            if let Some(id) = event
                .value
                .get("payload")
                .and_then(|p| p.get("id"))
                .and_then(Json::as_str)
            {
                return id.to_string();
            }
        }
    }
    String::new()
}

pub fn rollout_state(text: &str) -> RolloutState {
    let (events, torn) = events(text);
    let mut state = RolloutState {
        known: false,
        idle: false,
        hidden_waiting: false,
        approval_pending: false,
        torn_tail: torn,
        last_event: String::new(),
        session_id: session_id(&events),
        offset: events.last().map(|e| e.end).unwrap_or(0),
        sequence: events.len(),
        tail_hash: genesis_hash(),
        event_complete: !torn && !events.is_empty(),
    };
    let mut busy = false;
    let mut terminal_seen = false;
    for event in &events {
        state.tail_hash = chain_hash(&state.tail_hash, &event.raw);
        let kind = event_kind(&event.value);
        if !kind.is_empty() {
            state.last_event = kind.to_string();
        }
        match kind {
            "task_started" | "turn_started" | "user_message" => {
                busy = true;
                terminal_seen = false;
            }
            "task_complete" | "turn_complete" | "turn_aborted" => {
                busy = false;
                terminal_seen = true;
                state.approval_pending = false;
                state.hidden_waiting = false;
            }
            "exec_approval_request" | "apply_patch_approval_request" => {
                state.approval_pending = true;
                busy = true;
                terminal_seen = false;
            }
            "hidden_waiting" => {
                state.hidden_waiting = true;
                busy = true;
                terminal_seen = false;
            }
            _ => {}
        }
    }
    state.known =
        !state.session_id.is_empty() && !torn && (terminal_seen || busy);
    state.idle = state.known
        && terminal_seen
        && !busy
        && !state.approval_pending
        && !state.hidden_waiting;
    state
}

#[derive(Debug)]
pub struct ChainEntry {
    pub event_id: String,
    pub sequence: usize,
    pub start_offset: usize,
    pub end_offset: usize,
    pub prev_hash: String,
    pub event_hash: String,
}

#[derive(Debug)]
pub struct Receipt {
    pub session_id: String,
    pub payload_text: String,
    pub chain: Vec<ChainEntry>,
}

#[derive(Debug, PartialEq)]
pub enum ReceiptError {
    Missing,
    Unreadable,
    Mismatch,
}

/// Exact binding trailer appended to the visible turn text at
/// submit. Matching is exact-suffix on parsed user_message text,
/// so cmd-12 never matches cmd-123.
pub fn binding_trailer(
    command_id: &str,
    correlation_id: &str,
    payload_digest: &str,
    thread_id: &str,
    home_identity: &str,
) -> String {
    format!(
        "\n\n[kanso-command:{command_id} correlation:{correlation_id} \
         digest:{payload_digest} thread:{thread_id} home:{home_identity}]"
    )
}

fn message_text(value: &Json) -> Option<&str> {
    let payload = value.get("payload")?;
    payload
        .get("message")
        .and_then(Json::as_str)
        .or_else(|| payload.get("text").and_then(Json::as_str))
}

fn observed_event_id(event: &Event) -> String {
    if let Some(id) = event
        .value
        .get("payload")
        .and_then(|p| p.get("id"))
        .and_then(Json::as_str)
        .filter(|s| !s.is_empty())
    {
        return id.to_string();
    }
    digest(event.raw.as_bytes())
}

pub fn observe_receipt(
    text: &str,
    after_offset: usize,
    before_sequence: usize,
    before_tail_hash: &str,
    trailer: &str,
) -> Result<Receipt, ReceiptError> {
    if trailer.is_empty() || after_offset > text.len() {
        return Err(ReceiptError::Mismatch);
    }
    let (events, torn) = events(text);
    if torn {
        return Err(ReceiptError::Unreadable);
    }
    let mut hash = genesis_hash();
    let mut chain: Vec<ChainEntry> = Vec::new();
    let mut prefix_checked = after_offset == 0;
    if prefix_checked && (before_sequence != 0 || before_tail_hash != hash) {
        return Err(ReceiptError::Mismatch);
    }
    let mut found: Option<(usize, String)> = None;
    for event in &events {
        let prev_hash = hash.clone();
        hash = chain_hash(&prev_hash, &event.raw);
        if event.end <= after_offset {
            if event.end == after_offset {
                if event.sequence != before_sequence || hash != before_tail_hash
                {
                    return Err(ReceiptError::Mismatch);
                }
                prefix_checked = true;
            }
            continue;
        }
        if event.start < after_offset || !prefix_checked {
            return Err(ReceiptError::Mismatch);
        }
        chain.push(ChainEntry {
            event_id: observed_event_id(event),
            sequence: event.sequence,
            start_offset: event.start,
            end_offset: event.end,
            prev_hash,
            event_hash: hash.clone(),
        });
        if event_kind(&event.value) == "user_message" {
            if let Some(message) = message_text(&event.value) {
                if let Some(payload) = message.strip_suffix(trailer) {
                    if found.is_some() {
                        return Err(ReceiptError::Unreadable);
                    }
                    found = Some((chain.len() - 1, payload.to_string()));
                }
            }
        }
        if found.is_some() {
            break;
        }
    }
    let Some((match_index, payload_text)) = found else {
        return Err(ReceiptError::Missing);
    };
    chain.truncate(match_index + 1);
    Ok(Receipt {
        session_id: session_id(&events),
        payload_text,
        chain,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(kind: &str) -> String {
        format!("{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"{kind}\"}}}}\n")
    }
    fn meta() -> String {
        "{\"type\":\"session_meta\",\"payload\":{\"id\":\"thread-1\"}}\n"
            .to_string()
    }

    #[test]
    fn idle_only_on_terminal() {
        assert!(!rollout_state("").idle);
        assert!(!rollout_state(&meta()).idle);
        let commentary = format!("{}{}", meta(), line("agent_message"));
        assert!(!rollout_state(&commentary).idle);
        let busy = format!(
            "{}{}{}",
            meta(),
            line("task_started"),
            line("agent_message")
        );
        let state = rollout_state(&busy);
        assert!(state.known && !state.idle);
        let done = format!("{busy}{}", line("task_complete"));
        assert!(rollout_state(&done).idle);
        let approval = format!("{done}{}", line("exec_approval_request"));
        let state = rollout_state(&approval);
        assert!(!state.idle && state.approval_pending);
        let still = format!("{approval}{}", line("agent_message"));
        assert!(rollout_state(&still).approval_pending);
    }

    #[test]
    fn torn_or_malformed_fails_closed() {
        let torn = format!("{}{{\"type\":", meta());
        let state = rollout_state(&torn);
        assert!(state.torn_tail && !state.idle && !state.event_complete);
        let no_newline =
            format!("{}{}", meta(), line("task_complete").trim_end());
        assert!(!rollout_state(&no_newline).idle);
    }

    #[test]
    fn receipt_exact_suffix_only() {
        let trailer = binding_trailer(
            "cmd-12", "corr-1", "sha256:abc", "thread-1", "home-1",
        );
        let before = format!("{}{}", meta(), line("task_complete"));
        let snapshot = rollout_state(&before);
        let user = format!(
            "{{\"payload\":{{\"type\":\"user_message\",\"message\":{}}}}}\n",
            Json::string(&format!("hello{trailer}")).to_string_compact()
        );
        let text = format!("{before}{}{user}", line("task_started"));
        let receipt = observe_receipt(
            &text,
            snapshot.offset,
            snapshot.sequence,
            &snapshot.tail_hash,
            &trailer,
        )
        .expect("exact receipt");
        assert_eq!(receipt.payload_text, "hello");
        assert_eq!(receipt.chain.len(), 2);
        assert_eq!(receipt.chain[0].prev_hash, snapshot.tail_hash);
        assert_eq!(receipt.chain[1].sequence, snapshot.sequence + 2);
        // Match only in the old prefix: not a receipt.
        let err = observe_receipt(
            &text,
            text.len(),
            snapshot.sequence + 2,
            &receipt.chain[1].event_hash,
            &trailer,
        );
        assert_eq!(err.unwrap_err(), ReceiptError::Missing);
        // cmd-123 never matches the cmd-12 event.
        let other = binding_trailer(
            "cmd-123", "corr-1", "sha256:abc", "thread-1", "home-1",
        );
        assert_eq!(
            observe_receipt(
                &text,
                snapshot.offset,
                snapshot.sequence,
                &snapshot.tail_hash,
                &other,
            )
            .unwrap_err(),
            ReceiptError::Missing
        );
        // Replaced prefix: pinned tail hash does not reproduce.
        assert_eq!(
            observe_receipt(
                &text,
                snapshot.offset,
                snapshot.sequence,
                &genesis_hash(),
                &trailer,
            )
            .unwrap_err(),
            ReceiptError::Mismatch
        );
    }
}
