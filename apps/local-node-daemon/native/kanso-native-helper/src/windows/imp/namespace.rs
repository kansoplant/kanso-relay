//! Namespace durability helpers (split from `imp` for the
//! ES-21 400-line ceiling): parent-directory flush after a
//! namespace change, plain-file handle check, write-through
//! replace and delete. Behaviour is unchanged from `imp`.

use super::{
    flush_handle, last_error, open, wide, DeleteFileW, FileAttributeTagInfo,
    GetFileInformationByHandleEx, Handle, MoveFileExW, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, GENERIC_WRITE, OPEN_EXISTING,
};
use crate::windows::{parent_directory, PrimitiveError, PrimitiveResult};

const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

/// Flush the parent directory entry after a namespace change
/// (create / replace / delete) so the new name binding is pushed
/// to storage, not only the file's own bytes. The directory is
/// opened without following reparse points and must prove it is
/// a plain directory on the open handle before the flush. A
/// failure here means the namespace change may not survive
/// power loss: callers surface it, never report success.
pub(crate) fn flush_parent_directory(path: &str) -> PrimitiveResult<()> {
    // Only ever called after a namespace mutation succeeded:
    // any failure here is an unknown outcome, not proof the
    // mutation did not happen.
    flush_parent_directory_inner(path).map_err(|e| e.unknown_outcome())
}

fn flush_parent_directory_inner(path: &str) -> PrimitiveResult<()> {
    let parent = parent_directory(path)
        .ok_or_else(|| PrimitiveError::guard("namespace_parent_unavailable"))?;
    let handle = open(
        &parent,
        GENERIC_WRITE | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
    )?;
    let mut info = FileAttributeTagInfo::default();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle.0,
            FILE_ATTRIBUTE_TAG_INFO,
            &mut info as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<FileAttributeTagInfo>() as u32,
        )
    };
    if ok == 0 {
        return Err(last_error(
            "GetFileInformationByHandleEx(FileAttributeTagInfo)",
        ));
    }
    if info.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.reparse_tag != 0 {
        return Err(PrimitiveError::guard("reparse_point"));
    }
    if info.file_attributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
        return Err(PrimitiveError::guard("path_kind_mismatch"));
    }
    flush_handle(handle.0)
}

/// Refuse a reparse point or directory where a plain file is
/// required, observed on the open handle itself.
pub(crate) fn ensure_plain_file(handle: Handle) -> PrimitiveResult<()> {
    let mut info = FileAttributeTagInfo::default();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FILE_ATTRIBUTE_TAG_INFO,
            &mut info as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<FileAttributeTagInfo>() as u32,
        )
    };
    if ok == 0 {
        return Err(last_error(
            "GetFileInformationByHandleEx(FileAttributeTagInfo)",
        ));
    }
    if info.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.reparse_tag != 0 {
        return Err(PrimitiveError::guard("reparse_point"));
    }
    if info.file_attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        return Err(PrimitiveError::guard("path_kind_mismatch"));
    }
    Ok(())
}

pub fn move_replace(tmp: &str, final_path: &str) -> PrimitiveResult<()> {
    let from = wide(tmp);
    let to = wide(final_path);
    // MOVEFILE_WRITE_THROUGH: the move does not return until it
    // is performed on disk. (REPLACEFILE_WRITE_THROUGH on the
    // ReplaceFile API is the unsupported flag; MoveFileExW
    // write-through is documented.) The parent directory is
    // then flushed so the replaced name binding itself is
    // pushed to storage. Either failure surfaces as an error:
    // publication outcome is unknown and held by the caller,
    // never reported as durable success.
    let flags = MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH;
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), flags) } == 0 {
        // The move may or may not have landed; only
        // re-inspection of tmp/final settles it.
        return Err(last_error("MoveFileExW").unknown_outcome());
    }
    flush_parent_directory(final_path)?;
    // Source name removal lives in the source parent; flush it
    // too when it differs from the destination parent.
    match (parent_directory(tmp), parent_directory(final_path)) {
        (Some(src), Some(dst)) if !src.eq_ignore_ascii_case(&dst) => flush_parent_directory(tmp),
        _ => Ok(()),
    }
}

pub(crate) fn delete_file(path: &str) -> PrimitiveResult<()> {
    let name = wide(path);
    if unsafe { DeleteFileW(name.as_ptr()) } == 0 {
        return Err(last_error("DeleteFileW"));
    }
    // A deletion is a namespace change too: flush the parent
    // so a removed lock/tmp name cannot reappear after power
    // loss and wedge recovery.
    flush_parent_directory(path)
}
