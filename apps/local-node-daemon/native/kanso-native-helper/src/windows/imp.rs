//! Win32 core shared by the primitive modules. Handle-based only:
//! every check observes the object that was opened, never a
//! re-resolved path (stream enumeration is the one path-based call,
//! in `windows_inspect`, as the native plan specifies).

use super::{
    evaluate_append_guard, identity_matches, protected_sddl, ExpectedIdentity, GuardPolicy,
    PrimitiveError, PrimitiveResult,
};
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::ptr;

pub(crate) type Handle = *mut core::ffi::c_void;
pub(crate) const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
pub(crate) const GENERIC_READ: u32 = 0x8000_0000;
pub(crate) const GENERIC_WRITE: u32 = 0x4000_0000;
pub(crate) const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
pub(crate) const READ_CONTROL: u32 = 0x0002_0000;
pub(crate) const FILE_SHARE_READ: u32 = 0x1;
pub(crate) const FILE_SHARE_WRITE: u32 = 0x2;
pub(crate) const FILE_SHARE_DELETE: u32 = 0x4;
pub(crate) const CREATE_NEW: u32 = 1;
pub(crate) const OPEN_EXISTING: u32 = 3;
pub(crate) const OPEN_ALWAYS: u32 = 4;
pub(crate) const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
pub(crate) const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
pub(crate) const FILE_FLAG_WRITE_THROUGH: u32 = 0x8000_0000;
pub(crate) const ERROR_FILE_NOT_FOUND: i64 = 2;
pub(crate) const ERROR_PATH_NOT_FOUND: i64 = 3;

const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_ATTRIBUTE_TAG_INFO: u32 = 9;

#[repr(C)]
pub(crate) struct SecurityAttributes {
    pub length: u32,
    pub security_descriptor: *mut core::ffi::c_void,
    pub inherit_handle: i32,
}

#[repr(C)]
#[derive(Default)]
struct FileAttributeTagInfo {
    file_attributes: u32,
    reparse_tag: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        security: *mut SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
    fn CreateDirectoryW(name: *const u16, security: *mut SecurityAttributes) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
    fn WriteFile(
        handle: Handle,
        buffer: *const u8,
        bytes_to_write: u32,
        bytes_written: *mut u32,
        overlapped: *mut core::ffi::c_void,
    ) -> i32;
    fn ReadFile(
        handle: Handle,
        buffer: *mut u8,
        bytes_to_read: u32,
        bytes_read: *mut u32,
        overlapped: *mut core::ffi::c_void,
    ) -> i32;
    fn FlushFileBuffers(handle: Handle) -> i32;
    fn SetFilePointerEx(
        handle: Handle,
        distance: i64,
        new_pointer: *mut i64,
        method: u32,
    ) -> i32;
    fn MoveFileExW(existing: *const u16, new_name: *const u16, flags: u32) -> i32;
    fn DeleteFileW(name: *const u16) -> i32;
    fn GetFileInformationByHandleEx(
        handle: Handle,
        class: u32,
        info: *mut core::ffi::c_void,
        size: u32,
    ) -> i32;
    pub(crate) fn GetLastError() -> u32;
    pub(crate) fn LocalFree(memory: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
}

#[link(name = "advapi32")]
extern "system" {
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string_sd: *const u16,
        revision: u32,
        security_descriptor: *mut *mut core::ffi::c_void,
        size: *mut u32,
    ) -> i32;
}

pub(crate) fn wide(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain([0]).collect()
}

pub(crate) fn last_error(operation: &str) -> PrimitiveError {
    let errno = unsafe { GetLastError() } as i64;
    PrimitiveError {
        code: format!("win32:{operation}"),
        errno,
    }
}

pub(crate) struct OwnedHandle(pub Handle);
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(self.0) };
        }
    }
}

pub(crate) fn open(
    path: &str,
    access: u32,
    share: u32,
    disposition: u32,
    flags: u32,
) -> PrimitiveResult<OwnedHandle> {
    let name = wide(path);
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            access,
            share,
            ptr::null_mut(),
            disposition,
            flags,
            ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(last_error("CreateFileW"));
    }
    Ok(OwnedHandle(handle))
}

pub(crate) fn write_all(handle: Handle, bytes: &[u8]) -> PrimitiveResult<()> {
    let mut total = 0usize;
    while total < bytes.len() {
        let mut written = 0u32;
        let chunk = (bytes.len() - total).min(u32::MAX as usize) as u32;
        let ok = unsafe {
            WriteFile(
                handle,
                bytes[total..].as_ptr(),
                chunk,
                &mut written,
                ptr::null_mut(),
            )
        };
        if ok == 0 || written == 0 {
            return Err(last_error("WriteFile"));
        }
        total += written as usize;
    }
    Ok(())
}

pub(crate) fn read_all(handle: Handle, cap: usize) -> PrimitiveResult<Vec<u8>> {
    let mut out = Vec::new();
    let mut buffer = [0u8; 65536];
    loop {
        let mut read = 0u32;
        let ok = unsafe {
            ReadFile(
                handle,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                &mut read,
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            // ERROR_BROKEN_PIPE (109) is EOF for pipes; files return
            // success with zero bytes at EOF.
            if unsafe { GetLastError() } == 109 {
                break;
            }
            return Err(last_error("ReadFile"));
        }
        if read == 0 {
            break;
        }
        out.extend_from_slice(&buffer[..read as usize]);
        if out.len() > cap {
            return Err(PrimitiveError {
                code: "anchor_too_large".to_string(),
                errno: 0,
            });
        }
    }
    Ok(out)
}

pub(crate) fn flush_handle(handle: Handle) -> PrimitiveResult<()> {
    if unsafe { FlushFileBuffers(handle) } == 0 {
        return Err(last_error("FlushFileBuffers"));
    }
    Ok(())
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
        return Err(last_error("GetFileInformationByHandleEx(FileAttributeTagInfo)"));
    }
    if info.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.reparse_tag != 0 {
        return Err(PrimitiveError::guard("reparse_point"));
    }
    if info.file_attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        return Err(PrimitiveError::guard("path_kind_mismatch"));
    }
    Ok(())
}

struct OwnedDescriptor(*mut core::ffi::c_void);
impl Drop for OwnedDescriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

fn protected_descriptor(
    owner_sid: &str,
    allow_system: bool,
) -> PrimitiveResult<OwnedDescriptor> {
    let sddl = protected_sddl(owner_sid, allow_system)?;
    let sddl_wide = wide(&sddl);
    let mut descriptor: *mut core::ffi::c_void = ptr::null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_wide.as_ptr(),
            1, // SDDL_REVISION_1
            &mut descriptor,
            ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(last_error("ConvertStringSecurityDescriptor"));
    }
    Ok(OwnedDescriptor(descriptor))
}

/// CREATE_NEW file with the protected DACL set atomically by
/// SECURITY_ATTRIBUTES; the handle stays open for the caller.
pub(crate) fn create_protected_file(
    path: &str,
    owner_sid: &str,
    allow_system: bool,
    extra_flags: u32,
) -> PrimitiveResult<OwnedHandle> {
    let descriptor = protected_descriptor(owner_sid, allow_system)?;
    let mut attrs = SecurityAttributes {
        length: std::mem::size_of::<SecurityAttributes>() as u32,
        security_descriptor: descriptor.0,
        inherit_handle: 0,
    };
    let name = wide(path);
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE,
            0,
            &mut attrs,
            CREATE_NEW,
            FILE_FLAG_OPEN_REPARSE_POINT | extra_flags,
            ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(last_error("CreateFileW(CREATE_NEW)"));
    }
    Ok(OwnedHandle(handle))
}

pub fn create_protected(
    path: &str,
    directory: bool,
    owner_sid: &str,
    allow_system: bool,
) -> PrimitiveResult<()> {
    if !directory {
        create_protected_file(path, owner_sid, allow_system, 0)?;
        return Ok(());
    }
    let descriptor = protected_descriptor(owner_sid, allow_system)?;
    let mut attrs = SecurityAttributes {
        length: std::mem::size_of::<SecurityAttributes>() as u32,
        security_descriptor: descriptor.0,
        inherit_handle: 0,
    };
    let name = wide(path);
    if unsafe { CreateDirectoryW(name.as_ptr(), &mut attrs) } == 0 {
        return Err(last_error("CreateDirectoryW"));
    }
    Ok(())
}

/// Guard + identity pin on the exact open handle, before any byte.
fn guard_handle(
    handle: Handle, path: &str, policy: &GuardPolicy, expected: &ExpectedIdentity,
) -> PrimitiveResult<()> {
    let facts = crate::windows_inspect::inspect_open_handle(handle, path)?;
    if let Some(reason) = evaluate_append_guard(&facts, policy) {
        return Err(PrimitiveError::guard(reason));
    }
    if !identity_matches(&facts, expected) {
        return Err(PrimitiveError::guard("identity_swap"));
    }
    Ok(())
}

/// Append one frame write-through + flush; guard/identity pin are
/// mandatory. Share READ only: no concurrent write/delete/rename.
pub fn append_write_through(
    path: &str,
    bytes: &[u8],
    guard: &GuardPolicy,
    expected: &ExpectedIdentity,
) -> PrimitiveResult<()> {
    let handle = open(
        path,
        GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL,
        FILE_SHARE_READ,
        OPEN_EXISTING,
        FILE_FLAG_WRITE_THROUGH | FILE_FLAG_OPEN_REPARSE_POINT,
    )?;
    guard_handle(handle.0, path, guard, expected)?;
    // FILE_END = 2
    if unsafe { SetFilePointerEx(handle.0, 0, ptr::null_mut(), 2) } == 0 {
        return Err(last_error("SetFilePointerEx"));
    }
    write_all(handle.0, bytes)?;
    flush_handle(handle.0)
}

pub fn flush_file(
    path: &str, guard: &GuardPolicy, expected: &ExpectedIdentity,
) -> PrimitiveResult<()> {
    let handle = open(
        path,
        GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL,
        FILE_SHARE_READ,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
    )?;
    guard_handle(handle.0, path, guard, expected)?;
    flush_handle(handle.0)
}

pub fn move_replace(tmp: &str, final_path: &str) -> PrimitiveResult<()> {
    let from = wide(tmp);
    let to = wide(final_path);
    // No MOVEFILE_WRITE_THROUGH: unsupported for replace moves;
    // namespace persistence stays unqualified (WINDOWS-DURABILITY.md).
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING) } == 0 {
        return Err(last_error("MoveFileExW"));
    }
    Ok(())
}

pub(crate) fn delete_file(path: &str) -> PrimitiveResult<()> {
    let name = wide(path);
    if unsafe { DeleteFileW(name.as_ptr()) } == 0 {
        return Err(last_error("DeleteFileW"));
    }
    Ok(())
}


mod process;
pub use process::verify_process;
