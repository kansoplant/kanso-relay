//! Anchor tmp lifecycle: CREATE_NEW protected tmp file, write +
//! FlushFileBuffers, read back through a guarded handle, remove.
//! Publication itself (moveReplace) stays in `windows::imp`; the
//! namespace-persistence claim stays unqualified until Gate 3.

#[cfg(not(windows))]
use crate::windows::PrimitiveError;
use crate::windows::PrimitiveResult;

/// Anchors are small records; refuse absurd reads instead of
/// buffering unbounded bytes into the JSON protocol.
#[cfg(windows)]
const MAX_ANCHOR_BYTES: usize = 16 * 1024 * 1024;

#[cfg(not(windows))]
pub fn write_anchor_tmp(
    _path: &str,
    _bytes: &[u8],
    _owner_sid: &str,
    _allow_system: bool,
) -> PrimitiveResult<()> {
    Err(PrimitiveError::unavailable("writeAnchorTmp"))
}
#[cfg(not(windows))]
pub fn flush_anchor_tmp(_path: &str) -> PrimitiveResult<()> {
    Err(PrimitiveError::unavailable("flushAnchorTmp"))
}
#[cfg(not(windows))]
pub fn read_anchor(_path: &str) -> PrimitiveResult<Vec<u8>> {
    Err(PrimitiveError::unavailable("readAnchor"))
}
#[cfg(not(windows))]
pub fn remove_tmp(_path: &str) -> PrimitiveResult<()> {
    Err(PrimitiveError::unavailable("removeTmp"))
}

#[cfg(windows)]
pub use imp::{flush_anchor_tmp, read_anchor, remove_tmp, write_anchor_tmp};

#[cfg(windows)]
mod imp {
    use super::{PrimitiveResult, MAX_ANCHOR_BYTES};
    use crate::windows::imp::{
        create_protected_file, delete_file, ensure_plain_file, flush_handle, open, read_all,
        write_all, FILE_FLAG_OPEN_REPARSE_POINT, FILE_FLAG_WRITE_THROUGH, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ, GENERIC_READ, GENERIC_WRITE, OPEN_EXISTING, READ_CONTROL,
        ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
    };

    /// CREATE_NEW with the protected DACL in SECURITY_ATTRIBUTES
    /// (atomic at creation, handle kept), write all bytes, flush
    /// the file, close. On failure the tmp file is left for the
    /// caller's removeTmp; it is never silently adopted.
    pub fn write_anchor_tmp(
        path: &str,
        bytes: &[u8],
        owner_sid: &str,
        allow_system: bool,
    ) -> PrimitiveResult<()> {
        let handle = create_protected_file(
            path,
            owner_sid,
            allow_system,
            FILE_FLAG_WRITE_THROUGH,
        )?;
        write_all(handle.0, bytes)?;
        flush_handle(handle.0)
    }

    pub fn flush_anchor_tmp(path: &str) -> PrimitiveResult<()> {
        let handle = open(
            path,
            GENERIC_WRITE,
            FILE_SHARE_READ,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
        )?;
        ensure_plain_file(handle.0)?;
        flush_handle(handle.0)
    }

    /// Guarded read-back: OPEN_REPARSE_POINT, share READ, plain
    /// file only. ACL policy is the caller's inspectPath check;
    /// this op proves the bytes of the object actually opened.
    pub fn read_anchor(path: &str) -> PrimitiveResult<Vec<u8>> {
        let handle = open(
            path,
            GENERIC_READ | FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_SHARE_READ,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
        )?;
        ensure_plain_file(handle.0)?;
        read_all(handle.0, MAX_ANCHOR_BYTES)
    }

    /// Missing tmp is success: publication cleanup must be safe to
    /// run after the move already consumed the tmp file.
    pub fn remove_tmp(path: &str) -> PrimitiveResult<()> {
        match delete_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.errno == ERROR_FILE_NOT_FOUND || e.errno == ERROR_PATH_NOT_FOUND => {
                Ok(())
            }
            Err(e) => Err(e),
        }
    }
}
