//! Session observation (Owner-approved): ONE proxy connection via
//! `upstream::connect`, whitelisted JSON-RPC only — initialize,
//! initialized, thread/loaded/list, thread/resume {threadId,
//! excludeTurns:true} with NO overrides, mcpServerStatus/list
//! {threadId}, hooks/list {threadId}. No turn/start, no
//! unsubscribe; dropped after. Absent from loaded list is
//! `NotLoaded`: resume never forces a load. Any error/malformed
//! shape/20s deadline fails closed; no policy value is invented.
//! Framing reuses upstream's public frame/upgrade_request/Decoder
//! via `upstream` (only module naming `agent_relay_node`). Its
//! pong helper is not public: pings stay buffered unanswered on
//! this short connection; requiring one fails closed by deadline.

use std::collections::BTreeSet;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use crate::json::Json;
use crate::upstream::{
    connect, frame, upgrade_request, Decoder, FacadeConfig, ProxyStream,
    OBSERVE_TIMEOUT,
};

/// Observed facts for one already-loaded thread.
pub struct ObservedThread {
    pub id: String, pub cwd: String, pub model: String,
    pub sandbox: String, pub approval: String,
    pub network_access: bool, pub mcp_servers: Vec<String>,
    pub hook_trust: Option<String>,
}

pub enum ObserveError { NotLoaded, Failed }

type ObserveResult<T> = Result<T, String>;

struct Client {
    stream: Box<dyn ProxyStream>, decoder: Decoder,
    responses: Vec<Json>, next_id: i64, seed: u64, deadline: Instant,
}

impl Client {
    /// Mask/key bytes: xorshift64* over a time/pid seed (the
    /// upstream random source is not public). These only mask
    /// frames and name the upgrade key, never secrets.
    fn rand_bytes<const N: usize>(&mut self) -> [u8; N] {
        let mut out = [0u8; N];
        for byte in &mut out {
            let mut x = self.seed;
            x ^= x >> 12;
            x ^= x << 25;
            x ^= x >> 27;
            self.seed = x;
            *byte = (x.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 56) as u8;
        }
        out
    }
    fn open(cfg: &FacadeConfig, deadline: Instant) -> ObserveResult<Client> {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64).unwrap_or(0);
        let seed = nanos ^ (u64::from(std::process::id()) << 32)
            ^ nanos.rotate_left(23);
        let mut client = Client {
            stream: connect(cfg).map_err(|e| e.to_string())?,
            decoder: Decoder::default(),
            responses: Vec::new(),
            next_id: 2,
            seed: if seed == 0 { 0x9e37_79b9_7f4a_7c15 } else { seed },
            deadline,
        };
        let key = client.rand_bytes::<16>();
        client.write(&upgrade_request(&key))?;
        while !client.decoder.is_upgraded() {
            client.read_chunk()?;
        }
        let result = client.request_with_id(1, "initialize", Json::obj(vec![
            ("clientInfo", Json::obj(vec![
                ("name", Json::string("kanso-native-helper")),
                ("title", Json::string("KANSO Local Node Daemon")),
                ("version", Json::string(env!("CARGO_PKG_VERSION"))),
            ])),
            ("capabilities", Json::obj(vec![("experimentalApi", Json::Bool(true))])),
        ]))?;
        if !matches!(result, Json::Obj(_)) {
            return Err("initialize result is not an object".into());
        }
        client.send(&Json::obj(vec![
            ("method", Json::string("initialized")),
            ("params", Json::obj(vec![]))]))?;
        Ok(client)
    }
    fn write(&mut self, bytes: &[u8]) -> ObserveResult<()> {
        if Instant::now() >= self.deadline {
            return Err("observation deadline passed".into());
        }
        self.stream.write_all(bytes, self.deadline).map_err(|e| e.to_string())
    }
    fn send(&mut self, message: &Json) -> ObserveResult<()> {
        let mask = self.rand_bytes::<4>();
        self.write(&frame(message.to_string_compact().as_bytes(), mask))
    }
    fn request(&mut self, method: &str, params: Json) -> ObserveResult<Json> {
        let id = self.next_id;
        self.next_id += 1;
        self.request_with_id(id, method, params)
    }
    fn request_with_id(&mut self, id: i64, method: &str, params: Json)
        -> ObserveResult<Json>
    {
        self.send(&Json::obj(vec![
            ("method", Json::string(method)),
            ("id", Json::Num(id as f64)),
            ("params", params),
        ]))?;
        loop {
            if let Some(at) = self.responses.iter()
                .position(|r| r.get("id") == Some(&Json::Num(id as f64)))
            {
                let response = self.responses.remove(at);
                if matches!(response.get("error"), Some(e) if *e != Json::Null) {
                    return Err(format!("{method} refused"));
                }
                return response.get("result").cloned()
                    .ok_or_else(|| format!("{method} has no result"));
            }
            self.read_chunk()?;
        }
    }
    fn read_chunk(&mut self) -> ObserveResult<()> {
        if self.decoder.is_closed() || Instant::now() >= self.deadline {
            return Err("proxy closed or deadline passed".into());
        }
        let chunk = self.stream.read(self.deadline).map_err(|e| e.to_string())?;
        if chunk.is_empty() {
            return Err("app-server closed the proxy".into());
        }
        let payloads = self.decoder.consume(&chunk)
            .map_err(|_| "malformed WebSocket frame".to_string())?;
        for payload in payloads {
            let text = std::str::from_utf8(&payload)
                .map_err(|_| "non-UTF8 app-server message".to_string())?;
            let value = crate::json::parse(text)
                .map_err(|_| "malformed app-server JSON".to_string())?;
            // Keep only responses; notifications and server
            // requests are never answered on this connection.
            if value.get("method").is_none()
                && matches!(value.get("id"), Some(Json::Num(_)))
            {
                self.responses.push(value);
            }
        }
        Ok(())
    }
}

fn req_str<'a>(value: &'a Json, key: &str) -> ObserveResult<&'a str> {
    value.get(key).and_then(Json::as_str).filter(|s| !s.is_empty())
        .ok_or_else(|| format!("missing or invalid {key}"))
}
fn req_arr<'a>(value: &'a Json, key: &str) -> ObserveResult<&'a [Json]> {
    value.get(key).and_then(Json::as_arr)
        .ok_or_else(|| format!("missing or invalid {key}"))
}

/// One loaded-list page: found `thread_id`?, next cursor.
fn parse_loaded_page(result: &Json, thread_id: &str)
    -> ObserveResult<(bool, Option<String>)>
{
    let mut found = false;
    for entry in req_arr(result, "data")? {
        let id = entry.as_str().filter(|s| !s.is_empty())
            .ok_or("loaded list holds a non-string id")?;
        found |= id == thread_id;
    }
    match result.get("nextCursor") {
        Some(Json::Null) => Ok((found, None)),
        Some(Json::Str(cursor)) if !cursor.is_empty() =>
            Ok((found, Some(cursor.clone()))),
        _ => Err("loaded list nextCursor is malformed".into()),
    }
}
struct ResumeFacts {
    cwd: String, model: String, approval: String,
    sandbox: String, network_access: bool,
}

fn parse_resume(result: &Json, thread_id: &str) -> ObserveResult<ResumeFacts> {
    let thread = result.get("thread")
        .filter(|t| matches!(t, Json::Obj(_)))
        .ok_or("resume result has no thread object")?;
    if req_str(thread, "id")? != thread_id {
        return Err("resume answered for a different thread".into());
    }
    // Top-level cwd is authoritative; thread.cwd may only
    // corroborate it, never contradict it.
    let cwd = match (result.get("cwd"), thread.get("cwd")) {
        (Some(top), Some(inner)) if top != inner =>
            return Err("resume cwd values disagree".into()),
        (Some(top), _) => top,
        (None, Some(inner)) => inner,
        (None, None) => return Err("resume result has no cwd".into()),
    }.as_str().filter(|s| !s.is_empty())
        .ok_or("resume cwd is invalid")?.to_string();
    let sandbox = result.get("sandbox")
        .filter(|s| matches!(s, Json::Obj(_)))
        .ok_or("resume result has no sandbox object")?;
    let sandbox_type = req_str(sandbox, "type")?;
    if !matches!(sandbox_type, "readOnly" | "workspaceWrite" | "dangerFullAccess") {
        return Err("unknown sandbox type".into());
    }
    let network_access = match sandbox.get("networkAccess") {
        Some(Json::Bool(value)) => {
            if sandbox_type == "dangerFullAccess" && !value {
                return Err("dangerFullAccess without network".into());
            }
            *value
        }
        Some(_) => return Err("sandbox networkAccess is not a bool".into()),
        None => match sandbox_type {
            "dangerFullAccess" => true,
            "readOnly" => false,
            // workspaceWrite network state unknown: fail closed.
            _ => return Err("workspaceWrite networkAccess absent".into()),
        },
    };
    Ok(ResumeFacts {
        cwd,
        model: req_str(result, "model")?.to_string(),
        approval: req_str(result, "approvalPolicy")?.to_string(),
        sandbox: sandbox_type.to_string(),
        network_access,
    })
}

/// Sorted connected MCP server names; pagination beyond one
/// page is an error, never a partial list.
fn parse_mcp(result: &Json) -> ObserveResult<Vec<String>> {
    if result.get("nextCursor") != Some(&Json::Null) {
        return Err("mcpServerStatus/list nextCursor is not null".into());
    }
    let mut connected = BTreeSet::new();
    for server in req_arr(result, "data")? {
        let name = req_str(server, "name")?;
        if req_str(server, "runtimeStatus")? == "connected" {
            connected.insert(name.to_string());
        }
    }
    Ok(connected.into_iter().collect())
}

/// Enabled hooks only: all trusted|managed is "trusted",
/// none enabled is None, anything else is "untrusted".
fn parse_hooks(result: &Json) -> ObserveResult<Option<String>> {
    let (mut enabled, mut all_trusted) = (0usize, true);
    for group in req_arr(result, "data")? {
        if let Some(errors) = group.get("errors") {
            if !matches!(errors, Json::Arr(items) if items.is_empty()) {
                return Err("hooks/list reports group errors".into());
            }
        }
        for hook in req_arr(group, "hooks")? {
            match hook.get("enabled") {
                Some(Json::Bool(true)) => {
                    enabled += 1;
                    all_trusted &= matches!(
                        req_str(hook, "trustStatus")?, "trusted" | "managed");
                }
                Some(Json::Bool(false)) => {}
                _ => return Err("hook enabled flag is malformed".into()),
            }
        }
    }
    Ok(match (enabled, all_trusted) {
        (0, _) => None,
        (_, true) => Some("trusted".to_string()),
        (_, false) => Some("untrusted".to_string()),
    })
}

pub fn observe_thread(cfg: &FacadeConfig, thread_id: &str)
    -> Result<ObservedThread, ObserveError>
{
    let deadline = Instant::now() + OBSERVE_TIMEOUT;
    let mut client = Client::open(cfg, deadline)
        .map_err(|_| ObserveError::Failed)?;
    // Loaded check first, paging only until found/exhausted.
    // Absent means NotLoaded; resume never forces a load.
    let (mut cursor, mut seen, mut loaded): (Option<String>, _, _) =
        (None, BTreeSet::new(), false);
    for _ in 0..20 {
        let mut params = vec![("limit", Json::Num(1000.0))];
        if let Some(cursor) = &cursor {
            params.push(("cursor", Json::string(cursor)));
        }
        let result = client.request("thread/loaded/list", Json::obj(params))
            .map_err(|_| ObserveError::Failed)?;
        let (found, next) = parse_loaded_page(&result, thread_id)
            .map_err(|_| ObserveError::Failed)?;
        if found {
            loaded = true;
            break;
        }
        match next {
            None => { cursor = None; break; }
            Some(next) if seen.insert(next.clone()) => cursor = Some(next),
            Some(_) => return Err(ObserveError::Failed),
        }
    }
    if !loaded {
        // Page cap hit with cursor left is unknown, not absent.
        return Err(if cursor.is_some() { ObserveError::Failed }
            else { ObserveError::NotLoaded });
    }
    let by_thread = || Json::obj(vec![("threadId", Json::string(thread_id))]);
    let resume = client.request("thread/resume", Json::obj(vec![
            ("threadId", Json::string(thread_id)),
            ("excludeTurns", Json::Bool(true)),
        ])).and_then(|r| parse_resume(&r, thread_id))
        .map_err(|_| ObserveError::Failed)?;
    let mcp_servers = client.request("mcpServerStatus/list", by_thread())
        .and_then(|r| parse_mcp(&r)).map_err(|_| ObserveError::Failed)?;
    let hook_trust = client.request("hooks/list", by_thread())
        .and_then(|r| parse_hooks(&r)).map_err(|_| ObserveError::Failed)?;
    drop(client); // Close: no unsubscribe, no turn/start.
    Ok(ObservedThread {
        id: thread_id.to_string(), cwd: resume.cwd, model: resume.model,
        sandbox: resume.sandbox, approval: resume.approval,
        network_access: resume.network_access, mcp_servers, hook_trust,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(fixture: &str) -> Json { crate::json::parse(fixture).unwrap() }
    #[test]
    fn resume_workspace_write_maps_policy() {
        let facts = parse_resume(&result(
            r#"{"thread":{"id":"t1","cwd":"/repo"},"cwd":"/repo","model":"gpt-x",
            "approvalPolicy":"on-request",
            "sandbox":{"type":"workspaceWrite","networkAccess":true}}"#), "t1")
            .unwrap();
        assert_eq!((facts.cwd.as_str(), facts.model.as_str()), ("/repo", "gpt-x"));
        assert_eq!((facts.approval.as_str(), facts.sandbox.as_str()),
            ("on-request", "workspaceWrite"));
        assert!(facts.network_access);
    }
    #[test]
    fn resume_network_defaults_and_fail_closed() {
        let base = |sandbox: &str| result(&format!(
            r#"{{"thread":{{"id":"t1"}},"cwd":"/r","model":"m",
            "approvalPolicy":"never","sandbox":{sandbox}}}"#));
        assert!(parse_resume(&base(r#"{"type":"dangerFullAccess"}"#), "t1")
            .unwrap().network_access);
        assert!(!parse_resume(&base(r#"{"type":"readOnly"}"#), "t1")
            .unwrap().network_access);
        // workspaceWrite without networkAccess is unknown.
        assert!(parse_resume(&base(r#"{"type":"workspaceWrite"}"#), "t1").is_err());
        assert!(parse_resume(&base(r#"{"type":"externalSandbox"}"#), "t1").is_err());
        assert!(parse_resume(&base(r#"{"type":"readOnly"}"#), "other").is_err());
    }
    #[test]
    fn mcp_connected_sorted_and_pagination_rejected() {
        let names = parse_mcp(&result(
            r#"{"nextCursor":null,"data":[
              {"name":"zeta","runtimeStatus":"connected"},
              {"name":"alpha","runtimeStatus":"connected"},
              {"name":"beta","runtimeStatus":"failed"}]}"#)).unwrap();
        assert_eq!(names, ["alpha", "zeta"]);
        assert!(parse_mcp(&result(r#"{"nextCursor":"more","data":[]}"#)).is_err());
        assert!(parse_mcp(&result(r#"{"data":[]}"#)).is_err());
    }
    #[test]
    fn hook_trust_mapping() {
        let trusted = parse_hooks(&result(
            r#"{"data":[{"hooks":[
              {"enabled":true,"trustStatus":"trusted"},
              {"enabled":true,"trustStatus":"managed"},
              {"enabled":false,"trustStatus":"untrusted"}]}]}"#)).unwrap();
        assert_eq!(trusted.as_deref(), Some("trusted"));
        let none = parse_hooks(&result(
            r#"{"data":[{"hooks":[{"enabled":false,"trustStatus":"untrusted"}]}]}"#))
            .unwrap();
        assert_eq!(none, None);
        let untrusted = parse_hooks(&result(
            r#"{"data":[{"hooks":[
              {"enabled":true,"trustStatus":"trusted"},
              {"enabled":true,"trustStatus":"modified"}]}]}"#)).unwrap();
        assert_eq!(untrusted.as_deref(), Some("untrusted"));
    }
    #[test]
    fn loaded_page_found_cursor_and_malformed() {
        let (found, next) = parse_loaded_page(
            &result(r#"{"data":["a","t1"],"nextCursor":"page2"}"#), "t1").unwrap();
        assert!(found && next.as_deref() == Some("page2"));
        let (found, next) = parse_loaded_page(
            &result(r#"{"data":["a"],"nextCursor":null}"#), "t1").unwrap();
        assert!(!found && next.is_none());
        assert!(parse_loaded_page(&result(r#"{"data":[1]}"#), "t1").is_err());
    }
}
