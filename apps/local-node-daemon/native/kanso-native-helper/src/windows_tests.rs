//! Tests for `windows` (split for the ES-21 400-line ceiling).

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
    for bad in [
        "SY",
        "S-1-5",
        "S-1-5-18)(A;;FA;;;WD",
        "s-1-5-18",
        "",
        "S--5-18",
    ] {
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
    assert_eq!(
        evaluate_append_guard(&facts(vec![owner.clone()]), &policy(false)),
        None
    );
    // NULL DACL as synthesized by the inspector: Everyone full.
    assert_eq!(
        evaluate_append_guard(
            &facts(vec![ace(SID_EVERYONE, false, "full")]),
            &policy(false)
        ),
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
    assert_eq!(
        evaluate_append_guard(&f, &policy(false)),
        Some("hardlink_count")
    );
    let mut f = facts(vec![owner.clone()]);
    f.alternate_data_streams = vec![":hidden:$DATA".to_string()];
    assert_eq!(
        evaluate_append_guard(&f, &policy(false)),
        Some("alternate_data_stream")
    );
    let mut f = facts(vec![owner]);
    f.is_reparse = true;
    f.reparse_tag = 0xa000_000c;
    assert_eq!(
        evaluate_append_guard(&f, &policy(false)),
        Some("reparse_point")
    );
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
        identity: id.into(),
        final_path: fp.into(),
    };
    assert!(identity_matches(
        &f,
        &pin("vol:file", "\\\\?\\volume{guid}\\journal")
    ));
    assert!(!identity_matches(
        &f,
        &pin("vol:other", "\\\\?\\Volume{guid}\\journal")
    ));
    assert!(!identity_matches(
        &f,
        &pin("vol:file", "\\\\?\\Volume{guid}\\x\\journal")
    ));
}
