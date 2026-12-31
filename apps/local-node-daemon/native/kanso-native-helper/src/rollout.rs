//! Rollout (session JSONL) observation: idle/busy, hidden-waiting,
//! approval-pending, and receipt search. Read-only; a torn final line
//! is reported, never guessed past.

use crate::json::{parse, Json};

#[derive(Debug, PartialEq)]
pub struct RolloutState {
    pub idle: bool,
    pub hidden_waiting: bool,
    pub approval_pending: bool,
    pub torn_tail: bool,
    pub last_event: String,
}

pub fn rollout_state(text: &str) -> RolloutState {
    let mut state = RolloutState {
        idle: true,
        hidden_waiting: false,
        approval_pending: false,
        torn_tail: false,
        last_event: String::new(),
    };
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(value) = parse(line) else {
            state.torn_tail = true;
            continue;
        };
        let kind = event_kind(&value);
        if !kind.is_empty() {
            state.last_event = kind.to_string();
        }
        match kind {
            "task_started" | "turn_started" | "user_message" => state.idle = false,
            "task_complete" | "turn_complete" | "turn_aborted" | "agent_message" => {
                state.idle = true;
                state.approval_pending = false;
                state.hidden_waiting = false;
            }
            "exec_approval_request" | "apply_patch_approval_request" => {
                state.approval_pending = true;
                state.idle = false;
            }
            "hidden_waiting" => {
                state.hidden_waiting = true;
                state.idle = false;
            }
            _ => {}
        }
    }
    state
}

fn event_kind(value: &Json) -> &str {
    // Rollout lines are {type, payload:{type,...}} or flat {type,...}.
    if let Some(payload) = value.get("payload") {
        if let Some(kind) = payload.get("type").and_then(Json::as_str) {
            return kind;
        }
    }
    value.get("type").and_then(Json::as_str).unwrap_or("")
}

/// Receipt = a user-message event whose text carries the exact
/// command id. Returns the matching line index, if any.
pub fn find_receipt(text: &str, command_id: &str) -> Option<usize> {
    if command_id.is_empty() {
        return None;
    }
    for (index, line) in text.lines().enumerate() {
        let Ok(value) = parse(line) else { continue };
        if event_kind(&value) != "user_message" {
            continue;
        }
        if line.contains(command_id) {
            return Some(index);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_then_idle() {
        let busy = "{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\n";
        assert!(!rollout_state(busy).idle);
        let done = format!(
            "{busy}{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"task_complete\"}}}}\n"
        );
        assert!(rollout_state(&done).idle);
    }

    #[test]
    fn torn_tail_flagged() {
        assert!(rollout_state("{\"type\":\"task_started\"}\n{\"type\":").torn_tail);
    }

    #[test]
    fn receipt_needs_user_message() {
        let text = "{\"payload\":{\"type\":\"agent_message\",\"message\":\"cmd-1\"}}\n\
                    {\"payload\":{\"type\":\"user_message\",\"message\":\"run cmd-1\"}}\n";
        assert_eq!(find_receipt(text, "cmd-1"), Some(1));
        assert_eq!(find_receipt(text, ""), None);
    }
}
