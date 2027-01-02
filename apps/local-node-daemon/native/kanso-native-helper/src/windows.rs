//! Windows durability primitives (NativeWindowsPrimitives surface).
//! Handle-based Win32 only, no path-based shell tools. On non-Windows
//! every operation fails closed with `native_unavailable` so Linux
//! builds/tests can never manufacture a Windows durability claim.
//! Inspection lives in `windows_inspect`, the persistent lock holder
//! in `windows_lock`, anchor bytes in `windows_anchor`; this module
//! holds the shared types, pure policy logic and core file ops.

#[derive(Debug)]
pub struct PrimitiveError {
    pub code: String,
    pub errno: i64,
}

impl PrimitiveError {
    #[allow(dead_code)] // non-Windows stubs only
    pub fn unavailable(operation: &str) -> Self {
        PrimitiveError {
            code: format!("native_unavailable:{operation}"),
            errno: 0,
        }
    }
    #[allow(dead_code)] // Windows build + tests
    pub fn guard(reason: &str) -> Self {
        PrimitiveError {
            code: format!("guard_{reason}"),
            errno: 0,
        }
    }
    /// Mark a failure that happened AFTER a mutation was issued
    /// (create/move/delete/write/flush): the effect may already
    /// be durable, so the envelope must not claim
    /// provenNotSubmitted. Callers reconcile by re-inspection,
    /// never by blind retry.
    pub fn unknown_outcome(mut self) -> Self {
        if !self.code.starts_with("outcome_unknown:") {
            self.code = format!("outcome_unknown:{}", self.code);
        }
        self
    }
    pub fn is_unknown_outcome(&self) -> bool {
        self.code.starts_with("outcome_unknown:")
    }
}

pub type PrimitiveResult<T> = Result<T, PrimitiveError>;

/// Observed process facts only. Environment provenance is NOT
/// observed by this helper, so it is reported as unknown by the
/// caller — never asserted from configured strings.
#[derive(Debug)]
pub struct ProcessFacts {
    pub pid: u32,
    pub start_time: String,
    pub executable: String,
    pub identity: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AclAceFact {
    pub sid: String,
    pub deny: bool,
    /// Coarse rights: read | write | read_write | full | none.
    pub rights: &'static str,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AclFacts {
    pub protected_dacl: bool,
    pub owner_sid: String,
    pub aces: Vec<AclAceFact>,
}

/// Handle-observed path facts (NativePathFacts in the JS contract).
/// `acl`/`final_path` are None only for a missing path, where no
/// handle exists to observe; every other failure is an error, never
/// clean-looking partial facts.
#[derive(Debug, Clone, PartialEq)]
pub struct PathFacts {
    pub exists: bool,
    pub kind: &'static str, // file | directory | other | missing
    pub is_reparse: bool,
    pub reparse_tag: u32,
    pub hard_link_count: u32,
    pub identity: String,
    pub acl: Option<AclFacts>,
    pub alternate_data_streams: Vec<String>,
    pub final_path: Option<String>,
}

impl PathFacts {
    #[allow(dead_code)] // Windows inspector only
    pub fn missing() -> Self {
        PathFacts {
            exists: false,
            kind: "missing",
            is_reparse: false,
            reparse_tag: 0,
            hard_link_count: 0,
            identity: String::new(),
            acl: None,
            alternate_data_streams: Vec::new(),
            final_path: None,
        }
    }
}

/// ACL policy for guarded append (mirrors JS AclPolicy).
#[derive(Debug, Clone)]
pub struct GuardPolicy {
    pub owner_sid: String,
    pub allow_system: bool,
}

/// Append identity pinned at open, re-verified per write/flush handle.
#[derive(Debug, Clone)]
pub struct ExpectedIdentity { pub identity: String, pub final_path: String }

#[allow(dead_code)] // Windows build + tests
pub fn identity_matches(facts: &PathFacts, expected: &ExpectedIdentity) -> bool {
    let norm = |p: &str| p.replace('/', "\\").trim_end_matches('\\').to_lowercase();
    facts.identity == expected.identity
        && facts.final_path.as_deref().map(norm) == Some(norm(&expected.final_path))
}

pub const SID_EVERYONE: &str = "S-1-1-0";
const SID_SYSTEM: &str = "S-1-5-18";
const BROAD_SIDS: [&str; 3] = [SID_EVERYONE, "S-1-5-11", "S-1-5-32-545"];

/// Strict SID shape `S-<rev>-<authority>(-<sub>)+`. The owner SID is
/// interpolated into an SDDL string at creation time, so anything
/// else (quotes, parentheses, aliases) is refused, never escaped
/// into a different descriptor than the caller asked for.
#[allow(dead_code)] // Windows build + tests
pub fn validate_sid(sid: &str) -> bool {
    let mut parts = sid.split('-');
    if parts.next() != Some("S") {
        return false;
    }
    let numbers: Vec<&str> = parts.collect();
    numbers.len() >= 3
        && numbers
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Protected owner-only DACL SDDL; SYSTEM only when policy allows.
#[allow(dead_code)] // Windows build + tests
pub fn protected_sddl(owner_sid: &str, allow_system: bool) -> PrimitiveResult<String> {
    if !validate_sid(owner_sid) {
        return Err(PrimitiveError::guard("acl_owner_sid_invalid"));
    }
    let mut sddl = format!("O:{owner_sid}D:P(A;;FA;;;{owner_sid})");
    if allow_system {
        sddl.push_str("(A;;FA;;;SY)");
    }
    Ok(sddl)
}

/// Coarse rights from an ACE access mask. Conservative: execute
/// counts as read access, powerful/unknown bits count as full, so
/// a foreign grant can never hide behind an unmapped bit. Only
/// SYNCHRONIZE-only (or empty) masks map to `none`.
#[allow(dead_code)]
pub fn rights_from_mask(mask: u32) -> &'static str {
    const GENERIC_ALL: u32 = 0x1000_0000;
    const MAXIMUM_ALLOWED: u32 = 0x0200_0000;
    const FILE_ALL_ACCESS: u32 = 0x001f_01ff;
    const READ_BITS: u32 = 0x8000_0000 // GENERIC_READ
        | 0x2000_0000 // GENERIC_EXECUTE (access, counts as read)
        | 0x0000_0001 // FILE_READ_DATA / LIST_DIRECTORY
        | 0x0000_0008 // FILE_READ_EA
        | 0x0000_0020 // FILE_EXECUTE / TRAVERSE
        | 0x0000_0080 // FILE_READ_ATTRIBUTES
        | 0x0002_0000; // READ_CONTROL
    const WRITE_BITS: u32 = 0x4000_0000 // GENERIC_WRITE
        | 0x0000_0002 // FILE_WRITE_DATA / ADD_FILE
        | 0x0000_0004 // FILE_APPEND_DATA / ADD_SUBDIRECTORY
        | 0x0000_0010 // FILE_WRITE_EA
        | 0x0000_0040 // FILE_DELETE_CHILD
        | 0x0000_0100 // FILE_WRITE_ATTRIBUTES
        | 0x0001_0000 // DELETE
        | 0x0004_0000 // WRITE_DAC
        | 0x0008_0000 // WRITE_OWNER
        | 0x0100_0000; // ACCESS_SYSTEM_SECURITY
    const KNOWN_BITS: u32 =
        READ_BITS | WRITE_BITS | GENERIC_ALL | MAXIMUM_ALLOWED | FILE_ALL_ACCESS | 0x0010_0000;
    if mask & (GENERIC_ALL | MAXIMUM_ALLOWED) != 0
        || mask & FILE_ALL_ACCESS == FILE_ALL_ACCESS
        || mask & !KNOWN_BITS != 0
    {
        return "full";
    }
    match (mask & READ_BITS != 0, mask & WRITE_BITS != 0) {
        (true, true) => "read_write",
        (true, false) => "read",
        (false, true) => "write",
        (false, false) => "none",
    }
}

/// The unnamed default stream is the file itself, not an ADS.
#[allow(dead_code)]
pub fn is_default_stream(name: &str) -> bool {
    name == "::$DATA"
}

/// Append guard over handle-observed facts, evaluated on the same
/// open handle before any byte is written. Mirrors the JS policy
/// (evaluatePathFacts + evaluateWindowsAcl + ADS refusal) so the
/// native side refuses even if the caller skipped its own checks.
/// Returns the distinct guard reason, or None when acceptable.
#[allow(dead_code)]
pub fn evaluate_append_guard(facts: &PathFacts, policy: &GuardPolicy) -> Option<&'static str> {
    if !facts.exists || facts.kind == "missing" {
        return Some("path_missing");
    }
    if facts.is_reparse || facts.reparse_tag != 0 {
        return Some("reparse_point");
    }
    if facts.kind != "file" {
        return Some("path_kind_mismatch");
    }
    if facts.hard_link_count != 1 {
        return Some("hardlink_count");
    }
    if !facts.alternate_data_streams.is_empty() {
        return Some("alternate_data_stream");
    }
    let acl = match &facts.acl {
        Some(acl) => acl,
        None => return Some("acl_unavailable"),
    };
    if !acl.protected_dacl {
        return Some("acl_not_protected");
    }
    if acl.owner_sid != policy.owner_sid {
        return Some("acl_owner_mismatch");
    }
    for ace in &acl.aces {
        if ace.deny {
            return Some("acl_deny_ace_unexpected");
        }
        if ace.rights == "none" {
            continue;
        }
        if BROAD_SIDS.contains(&ace.sid.as_str()) {
            return Some("acl_broad_grant");
        }
        if ace.sid == policy.owner_sid {
            continue;
        }
        if ace.sid == SID_SYSTEM && policy.allow_system {
            continue;
        }
        return Some("acl_foreign_grant");
    }
    None
}

/// Parent directory of a Windows path, or None for a root/relative
/// path with no parent entry to flush. Handles drive roots
/// (`C:\file` -> `C:\`) and UNC shares (`\\srv\share\file` ->
/// `\\srv\share\`); both separators are accepted.
pub(crate) fn parent_directory(path: &str) -> Option<String> {
    let trimmed = path.trim_end_matches(['\\', '/']);
    let idx = trimmed.rfind(['\\', '/'])?;
    if idx == 0 {
        return None;
    }
    let parent = &trimmed[..idx];
    // Drive root: `C:` alone is drive-relative, not the root.
    if parent.len() == 2 && parent.as_bytes()[1] == b':' {
        return Some(format!("{parent}\\"));
    }
    // UNC share root needs the trailing separator to name the share.
    if parent.starts_with("\\\\")
        && parent[2..].matches(['\\', '/']).count() == 1
    {
        return Some(format!("{parent}\\"));
    }
    Some(parent.to_string())
}

#[cfg(not(windows))]
pub fn append_write_through(
    _path: &str, _bytes: &[u8], _guard: &GuardPolicy, _expected: &ExpectedIdentity,
) -> PrimitiveResult<()> {
    Err(PrimitiveError::unavailable("openAppendWriteThrough"))
}
#[cfg(not(windows))]
pub fn flush_file(
    _path: &str, _guard: &GuardPolicy, _expected: &ExpectedIdentity,
) -> PrimitiveResult<()> {
    Err(PrimitiveError::unavailable("flushFile"))
}
#[cfg(not(windows))]
pub fn move_replace(_tmp: &str, _final_path: &str) -> PrimitiveResult<()> {
    Err(PrimitiveError::unavailable("moveReplace"))
}
#[cfg(not(windows))]
pub fn create_protected(
    _path: &str,
    _directory: bool,
    _owner_sid: &str,
    _allow_system: bool,
) -> PrimitiveResult<()> {
    Err(PrimitiveError::unavailable("createProtected"))
}
#[cfg(not(windows))]
pub fn verify_process(_pid: u32) -> PrimitiveResult<ProcessFacts> {
    Err(PrimitiveError::unavailable("verifyProcess"))
}

#[cfg(windows)]
pub(crate) mod imp;
#[cfg(windows)]
pub use imp::{
    append_write_through, create_protected, flush_file, move_replace, verify_process,
};

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(aces: Vec<AclAceFact>) -> PathFacts {
        PathFacts {
            exists: true,
            kind: "file",
            is_reparse: false,
            reparse_tag: 0,
            hard_link_count: 1,
            identity: "vol:file".to_string(),
            acl: Some(AclFacts {
                protected_dacl: true,
                owner_sid: "S-1-5-21-1".to_string(),
                aces,
            }),
            alternate_data_streams: Vec::new(),
            final_path: Some("\\\\?\\Volume{guid}\\journal".to_string()),
        }
    }
    fn ace(sid: &str, deny: bool, rights: &'static str) -> AclAceFact {
        AclAceFact {
            sid: sid.to_string(),
            deny,
            rights,
        }
    }
    fn policy(allow_system: bool) -> GuardPolicy {
        GuardPolicy {
            owner_sid: "S-1-5-21-1".to_string(),
            allow_system,
        }
    }

    #[test]
    fn rights_mapping_is_conservative() {
        assert_eq!(rights_from_mask(0x001f_01ff), "full"); // FILE_ALL_ACCESS
        assert_eq!(rights_from_mask(0x1000_0000), "full"); // GENERIC_ALL
        assert_eq!(rights_from_mask(0x0012_0089), "read"); // FILE_GENERIC_READ
        assert_eq!(rights_from_mask(0x0012_0116), "read_write"); // GENERIC_WRITE set
        assert_eq!(rights_from_mask(0x0000_0002), "write");
        assert_eq!(rights_from_mask(0x0000_0020), "read"); // execute is access
        assert_eq!(rights_from_mask(0x0010_0000), "none"); // SYNCHRONIZE only
        assert_eq!(rights_from_mask(0), "none");
        assert_eq!(rights_from_mask(0x0000_0200), "full"); // unknown bit
    }

    #[test]
    fn sid_validation_blocks_sddl_injection() {
        assert!(validate_sid("S-1-5-21-100-200-300-1001"));
        assert!(validate_sid("S-1-5-18"));
        for bad in ["SY", "S-1-5", "S-1-5-18)(A;;FA;;;WD", "s-1-5-18", "", "S--5-18"] {
            assert!(!validate_sid(bad), "{bad}");
        }
        assert_eq!(
            protected_sddl("S-1-5-18", true).unwrap(),
            "O:S-1-5-18D:P(A;;FA;;;S-1-5-18)(A;;FA;;;SY)"
        );
        assert!(protected_sddl("WD", false).is_err());
    }

    #[test]
    fn append_guard_mirrors_js_policy() {
        let owner = ace("S-1-5-21-1", false, "full");
        assert_eq!(evaluate_append_guard(&facts(vec![owner.clone()]), &policy(false)), None);
        // NULL DACL as synthesized by the inspector: Everyone full.
        assert_eq!(
            evaluate_append_guard(&facts(vec![ace(SID_EVERYONE, false, "full")]), &policy(false)),
            Some("acl_broad_grant")
        );
        assert_eq!(
            evaluate_append_guard(
                &facts(vec![owner.clone(), ace(SID_SYSTEM, false, "full")]),
                &policy(false)
            ),
            Some("acl_foreign_grant")
        );
        assert_eq!(
            evaluate_append_guard(
                &facts(vec![owner.clone(), ace(SID_SYSTEM, false, "full")]),
                &policy(true)
            ),
            None
        );
        assert_eq!(
            evaluate_append_guard(
                &facts(vec![owner.clone(), ace("S-1-5-21-2", true, "write")]),
                &policy(false)
            ),
            Some("acl_deny_ace_unexpected")
        );
        let mut f = facts(vec![owner.clone()]);
        f.hard_link_count = 2;
        assert_eq!(evaluate_append_guard(&f, &policy(false)), Some("hardlink_count"));
        let mut f = facts(vec![owner.clone()]);
        f.alternate_data_streams = vec![":hidden:$DATA".to_string()];
        assert_eq!(
            evaluate_append_guard(&f, &policy(false)),
            Some("alternate_data_stream")
        );
        let mut f = facts(vec![owner]);
        f.is_reparse = true;
        f.reparse_tag = 0xa000_000c;
        assert_eq!(evaluate_append_guard(&f, &policy(false)), Some("reparse_point"));
    }

    #[test]
    fn parent_directory_covers_drive_unc_and_relative() {
        assert_eq!(
            parent_directory(r"C:\state\registry\manifest.json").as_deref(),
            Some(r"C:\state\registry")
        );
        assert_eq!(
            parent_directory(r"C:\manifest.json").as_deref(),
            Some(r"C:\")
        );
        assert_eq!(
            parent_directory(r"\\srv\share\state\manifest.json").as_deref(),
            Some(r"\\srv\share\state")
        );
        assert_eq!(
            parent_directory(r"\\srv\share\manifest.json").as_deref(),
            Some(r"\\srv\share\")
        );
        assert_eq!(parent_directory("manifest.json"), None);
        assert_eq!(parent_directory(r"\manifest.json"), None);
    }

    #[test]
    fn identity_pin_refuses_swap_and_renamed_parent() {
        let f = facts(vec![ace("S-1-5-21-1", false, "full")]);
        let pin = |id: &str, fp: &str| ExpectedIdentity {
            identity: id.into(), final_path: fp.into() };
        assert!(identity_matches(&f, &pin("vol:file", "\\\\?\\volume{guid}\\journal")));
        assert!(!identity_matches(&f, &pin("vol:other", "\\\\?\\Volume{guid}\\journal")));
        assert!(!identity_matches(&f, &pin("vol:file", "\\\\?\\Volume{guid}\\x\\journal")));
    }
}
