//! Pure process-observation facts for the Codex seam: exact
//! canonical image comparison, the Windows creation-stamp
//! conversion, and allowed environment facts from one actual
//! environment read. No upstream symbols are named here; the
//! facade in `upstream.rs` composes these with the upstream
//! process table. Environment provenance is never synthesized
//! from argument strings or configured values: unreadable,
//! missing, conflicting or credential-carrying environments
//! stay unknown.

use std::path::Path;

/// Credential overrides that switch Codex away from the home
/// login; their presence anywhere in an observed environment
/// voids env provenance, and their values never leave here.
pub(crate) const CREDENTIAL_OVERRIDES: [&str; 3] = [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "CODEX_ACCESS_TOKEN",
];

/// Exact canonical-path equality (symlinks, `.`/`..`, case and
/// `\\?\` prefixes resolved by the OS). Unresolvable is unequal:
/// a basename match is never an image match.
pub(crate) fn canonical_eq(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// KANSO Windows start stamp (FILETIME ticks, hex) as the
/// upstream ProcessInfo start on Windows: microseconds since
/// the Unix epoch. None when the stamp cannot name a process.
pub(crate) fn filetime_hex_to_micros(stamp: &str) -> Option<u64> {
    const FILETIME_UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;
    u64::from_str_radix(stamp, 16)
        .ok()?
        .checked_sub(FILETIME_UNIX_EPOCH_TICKS)
        .map(|ticks| ticks / 10)
}

/// Allowed env facts from one actual environment read. `None`
/// environment (unreadable), a missing or conflicting home,
/// or any credential override keeps provenance unknown. Only
/// the two observed home values ever leave this function.
pub(crate) fn env_facts(
    environment: Option<&[String]>,
    home: &str,
) -> Option<Vec<(String, String)>> {
    let entries = environment?;
    let mut homes: [Option<String>; 2] = [None, None];
    for entry in entries {
        let Some((name, value)) = entry.split_once('=') else {
            continue;
        };
        let named = |want: &str| {
            if cfg!(windows) {
                name.eq_ignore_ascii_case(want)
            } else {
                name == want
            }
        };
        if CREDENTIAL_OVERRIDES.iter().any(|want| named(want)) {
            return None;
        }
        for (slot, want) in
            homes.iter_mut().zip(["CODEX_HOME", "CODEX_SQLITE_HOME"])
        {
            if named(want) {
                if slot.as_deref().is_some_and(|seen| seen != value) {
                    return None; // conflicting duplicates
                }
                *slot = Some(value.to_string());
            }
        }
    }
    let [codex_home, sqlite_home] = homes;
    if codex_home.as_deref() == Some(home)
        && sqlite_home.as_deref() == Some(home)
    {
        Some(vec![
            ("CODEX_HOME".to_string(), codex_home.unwrap()),
            ("CODEX_SQLITE_HOME".to_string(), sqlite_home.unwrap()),
        ])
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_facts_only_from_actual_read() {
        let home = "C:\\homes\\.codex-2";
        let clean = vec![
            format!("CODEX_HOME={home}"),
            format!("CODEX_SQLITE_HOME={home}"),
            "PATH=C:\\bin".to_string(),
        ];
        assert_eq!(
            env_facts(Some(&clean), home).map(|env| env.len()),
            Some(2)
        );
        // Unreadable environment: unknown, never synthesized.
        assert_eq!(env_facts(None, home), None);
        // Missing sqlite home, wrong home, credential override
        // and conflicting duplicates all stay unknown.
        assert_eq!(env_facts(Some(&clean[..1]), home), None);
        let wrong = vec![
            "CODEX_HOME=C:\\other".to_string(),
            format!("CODEX_SQLITE_HOME={home}"),
        ];
        assert_eq!(env_facts(Some(&wrong), home), None);
        let mut override_env = clean.clone();
        override_env.push("CODEX_ACCESS_TOKEN=secret".to_string());
        assert_eq!(env_facts(Some(&override_env), home), None);
        let mut duplicate = clean.clone();
        duplicate.push("CODEX_HOME=C:\\other".to_string());
        assert_eq!(env_facts(Some(&duplicate), home), None);
    }

    #[test]
    fn start_stamp_and_canonical_image_binding() {
        // 2027-01-01T00:00:00Z: epoch seconds x 10^7 ticks.
        let ticks =
            116_444_736_000_000_000u64 + 1_798_761_600 * 10_000_000;
        assert_eq!(
            filetime_hex_to_micros(&format!("{ticks:016x}")),
            Some(1_798_761_600_000_000)
        );
        assert_eq!(filetime_hex_to_micros("not-hex"), None);
        assert_eq!(filetime_hex_to_micros("0"), None);
        let temp = std::env::temp_dir();
        assert!(canonical_eq(&temp, &temp.join(".")));
        assert!(!canonical_eq(&temp, Path::new("/definitely/not/here")));
    }
}
