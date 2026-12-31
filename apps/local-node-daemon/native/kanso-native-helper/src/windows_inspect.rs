//! Handle-based path inspection: the object opened with
//! FILE_FLAG_OPEN_REPARSE_POINT is the object observed (identity,
//! reparse tag, hardlink count, owner/DACL, final path). Stream
//! enumeration (FindFirstStreamW) is path-based in the native plan;
//! it runs while the handle is held, and callers that also hold a
//! restrictive share mode (guarded append) keep the path pinned to
//! the same file. Any failure other than a missing path is an
//! error — partial facts that look clean are never returned.

use crate::windows::{PathFacts, PrimitiveError, PrimitiveResult};

#[cfg(not(windows))]
pub fn inspect_by_handle(_path: &str) -> PrimitiveResult<PathFacts> {
    Err(PrimitiveError::unavailable("inspectByHandle"))
}

#[cfg(windows)]
pub use imp::{inspect_by_handle, inspect_open_handle};

#[cfg(windows)]
mod imp {
    use super::{PathFacts, PrimitiveError, PrimitiveResult};
    use crate::windows::imp::{
        last_error, open, wide, Handle, LocalFree, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, INVALID_HANDLE_VALUE,
        OPEN_EXISTING, READ_CONTROL,
    };
    use crate::windows::{is_default_stream, rights_from_mask, AclAceFact, AclFacts, SID_EVERYONE};
    use std::ptr;

    const FILE_STANDARD_INFO: u32 = 1;
    const FILE_ATTRIBUTE_TAG_INFO: u32 = 9;
    const FILE_ID_INFO: u32 = 18;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    const FILE_TYPE_DISK: u32 = 1;
    const VOLUME_NAME_GUID: u32 = 1;
    const SE_FILE_OBJECT: u32 = 1;
    const OWNER_SECURITY_INFORMATION: u32 = 0x1;
    const DACL_SECURITY_INFORMATION: u32 = 0x4;
    const SE_DACL_PROTECTED: u16 = 0x1000;
    const ACE_TYPE_ALLOW: u8 = 0;
    const ACE_TYPE_DENY: u8 = 1;
    const ERROR_HANDLE_EOF: u32 = 38;

    #[repr(C)]
    #[derive(Default)]
    struct FileStandardInfo {
        allocation_size: i64,
        end_of_file: i64,
        number_of_links: u32,
        delete_pending: u8,
        directory: u8,
    }
    #[repr(C)]
    #[derive(Default)]
    struct FileAttributeTagInfo {
        file_attributes: u32,
        reparse_tag: u32,
    }
    #[repr(C)]
    #[derive(Default)]
    struct FileIdInfo {
        volume_serial: u64,
        file_id: [u8; 16],
    }
    #[repr(C)]
    struct Win32FindStreamData {
        stream_size: i64,
        stream_name: [u16; 296], // MAX_PATH + 36
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            handle: Handle,
            class: u32,
            info: *mut core::ffi::c_void,
            size: u32,
        ) -> i32;
        fn GetFileType(handle: Handle) -> u32;
        fn GetFinalPathNameByHandleW(
            handle: Handle,
            path: *mut u16,
            size: u32,
            flags: u32,
        ) -> u32;
        fn FindFirstStreamW(
            name: *const u16,
            level: u32,
            data: *mut Win32FindStreamData,
            flags: u32,
        ) -> Handle;
        fn FindNextStreamW(handle: Handle, data: *mut Win32FindStreamData) -> i32;
        fn FindClose(handle: Handle) -> i32;
        fn GetLastError() -> u32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn GetSecurityInfo(
            handle: Handle,
            object_type: u32,
            info: u32,
            owner: *mut *mut core::ffi::c_void,
            group: *mut *mut core::ffi::c_void,
            dacl: *mut *mut core::ffi::c_void,
            sacl: *mut *mut core::ffi::c_void,
            descriptor: *mut *mut core::ffi::c_void,
        ) -> u32;
        fn GetSecurityDescriptorControl(
            descriptor: *mut core::ffi::c_void,
            control: *mut u16,
            revision: *mut u32,
        ) -> i32;
        fn ConvertSidToStringSidW(sid: *mut core::ffi::c_void, string: *mut *mut u16) -> i32;
        fn IsValidSid(sid: *mut core::ffi::c_void) -> i32;
        fn GetLengthSid(sid: *mut core::ffi::c_void) -> u32;
    }

    fn info<T: Default>(handle: Handle, class: u32, label: &str) -> PrimitiveResult<T> {
        let mut value = T::default();
        let ok = unsafe {
            GetFileInformationByHandleEx(
                handle,
                class,
                &mut value as *mut T as *mut core::ffi::c_void,
                std::mem::size_of::<T>() as u32,
            )
        };
        if ok == 0 {
            return Err(last_error(label));
        }
        Ok(value)
    }

    fn final_path(handle: Handle) -> PrimitiveResult<String> {
        let mut capacity = 512u32;
        for _ in 0..4 {
            let mut buffer = vec![0u16; capacity as usize];
            let written = unsafe {
                GetFinalPathNameByHandleW(
                    handle,
                    buffer.as_mut_ptr(),
                    capacity,
                    VOLUME_NAME_GUID,
                )
            };
            if written == 0 {
                return Err(last_error("GetFinalPathNameByHandleW"));
            }
            if written < capacity {
                return Ok(String::from_utf16_lossy(&buffer[..written as usize]));
            }
            capacity = written + 1;
        }
        Err(PrimitiveError {
            code: "win32:GetFinalPathNameByHandleW".to_string(),
            errno: 0,
        })
    }

    fn stream_names(path: &str) -> PrimitiveResult<Vec<String>> {
        let name = wide(path);
        let mut data = Win32FindStreamData {
            stream_size: 0,
            stream_name: [0; 296],
        };
        let handle = unsafe { FindFirstStreamW(name.as_ptr(), 0, &mut data, 0) };
        if handle == INVALID_HANDLE_VALUE {
            // No streams at all (e.g. a directory): not an error.
            if unsafe { GetLastError() } == ERROR_HANDLE_EOF {
                return Ok(Vec::new());
            }
            return Err(last_error("FindFirstStreamW"));
        }
        let mut names = Vec::new();
        loop {
            let end = data
                .stream_name
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(data.stream_name.len());
            let stream = String::from_utf16_lossy(&data.stream_name[..end]);
            if !is_default_stream(&stream) {
                names.push(stream);
            }
            if unsafe { FindNextStreamW(handle, &mut data) } == 0 {
                let errno = unsafe { GetLastError() };
                unsafe { FindClose(handle) };
                if errno == ERROR_HANDLE_EOF {
                    return Ok(names);
                }
                return Err(PrimitiveError {
                    code: "win32:FindNextStreamW".to_string(),
                    errno: errno as i64,
                });
            }
        }
    }

    fn sid_string(sid: *mut core::ffi::c_void) -> PrimitiveResult<String> {
        if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
            return Err(PrimitiveError {
                code: "inspection_unknown:sid".to_string(),
                errno: 0,
            });
        }
        let mut text: *mut u16 = ptr::null_mut();
        if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
            return Err(last_error("ConvertSidToStringSidW"));
        }
        let mut len = 0usize;
        while unsafe { *text.add(len) } != 0 {
            len += 1;
        }
        let value =
            String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, len) });
        unsafe { LocalFree(text as *mut core::ffi::c_void) };
        Ok(value)
    }

    /// Parse a DACL in place with bounds checks on every ACE. ACE
    /// types other than plain allow/deny (object, callback, audit)
    /// are refused as unknown rather than guessed at: an unparsed
    /// grant must never read as absent.
    fn parse_dacl(dacl: *mut core::ffi::c_void) -> PrimitiveResult<Vec<AclAceFact>> {
        let bytes = dacl as *const u8;
        let read_u16 = |offset: usize| unsafe {
            u16::from_le_bytes([*bytes.add(offset), *bytes.add(offset + 1)])
        };
        let acl_size = read_u16(2) as usize;
        let ace_count = read_u16(4) as usize;
        let mut aces = Vec::new();
        let mut offset = 8usize; // sizeof(ACL)
        for _ in 0..ace_count {
            if offset + 8 > acl_size {
                return Err(unknown_acl());
            }
            let ace_type = unsafe { *bytes.add(offset) };
            let ace_size = read_u16(offset + 2) as usize;
            if ace_size < 8 || offset + ace_size > acl_size {
                return Err(unknown_acl());
            }
            if ace_type != ACE_TYPE_ALLOW && ace_type != ACE_TYPE_DENY {
                return Err(unknown_acl());
            }
            let mask = u32::from_le_bytes(unsafe {
                [
                    *bytes.add(offset + 4),
                    *bytes.add(offset + 5),
                    *bytes.add(offset + 6),
                    *bytes.add(offset + 7),
                ]
            });
            let sid = unsafe { bytes.add(offset + 8) } as *mut core::ffi::c_void;
            if unsafe { IsValidSid(sid) } == 0
                || unsafe { GetLengthSid(sid) } as usize > ace_size - 8
            {
                return Err(unknown_acl());
            }
            aces.push(AclAceFact {
                sid: sid_string(sid)?,
                deny: ace_type == ACE_TYPE_DENY,
                rights: rights_from_mask(mask),
            });
            offset += ace_size;
        }
        Ok(aces)
    }

    fn unknown_acl() -> PrimitiveError {
        PrimitiveError {
            code: "inspection_unknown:acl".to_string(),
            errno: 0,
        }
    }

    fn acl_facts(handle: Handle) -> PrimitiveResult<AclFacts> {
        let mut owner: *mut core::ffi::c_void = ptr::null_mut();
        let mut dacl: *mut core::ffi::c_void = ptr::null_mut();
        let mut descriptor: *mut core::ffi::c_void = ptr::null_mut();
        let status = unsafe {
            GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                ptr::null_mut(),
                &mut dacl,
                ptr::null_mut(),
                &mut descriptor,
            )
        };
        if status != 0 {
            return Err(PrimitiveError {
                code: "win32:GetSecurityInfo".to_string(),
                errno: status as i64,
            });
        }
        let result = (|| {
            let mut control: u16 = 0;
            let mut revision: u32 = 0;
            if unsafe {
                GetSecurityDescriptorControl(descriptor, &mut control, &mut revision)
            } == 0
            {
                return Err(last_error("GetSecurityDescriptorControl"));
            }
            let owner_sid = sid_string(owner)?;
            if dacl.is_null() {
                // NULL DACL grants everyone full control. Represent
                // it explicitly so policy refuses; never empty-clean.
                return Ok(AclFacts {
                    protected_dacl: false,
                    owner_sid,
                    aces: vec![AclAceFact {
                        sid: SID_EVERYONE.to_string(),
                        deny: false,
                        rights: "full",
                    }],
                });
            }
            Ok(AclFacts {
                protected_dacl: control & SE_DACL_PROTECTED != 0,
                owner_sid,
                aces: parse_dacl(dacl)?,
            })
        })();
        unsafe { LocalFree(descriptor) };
        result
    }

    /// Facts for an already-open handle. `path` is used only for
    /// stream enumeration (path-based in the native plan).
    pub fn inspect_open_handle(handle: Handle, path: &str) -> PrimitiveResult<PathFacts> {
        let tag: FileAttributeTagInfo =
            info(handle, FILE_ATTRIBUTE_TAG_INFO, "GetFileInformationByHandleEx(tag)")?;
        let standard: FileStandardInfo =
            info(handle, FILE_STANDARD_INFO, "GetFileInformationByHandleEx(standard)")?;
        let id: FileIdInfo = info(handle, FILE_ID_INFO, "GetFileInformationByHandleEx(id)")?;
        let kind = if unsafe { GetFileType(handle) } != FILE_TYPE_DISK {
            "other"
        } else if tag.file_attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
            "directory"
        } else {
            "file"
        };
        let file_id: String = id.file_id.iter().map(|b| format!("{b:02x}")).collect();
        Ok(PathFacts {
            exists: true,
            kind,
            is_reparse: tag.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || tag.reparse_tag != 0,
            reparse_tag: tag.reparse_tag,
            hard_link_count: standard.number_of_links,
            identity: format!("{:016x}:{file_id}", id.volume_serial),
            acl: Some(acl_facts(handle)?),
            alternate_data_streams: stream_names(path)?,
            final_path: Some(final_path(handle)?),
        })
    }

    pub fn inspect_by_handle(path: &str) -> PrimitiveResult<PathFacts> {
        // BACKUP_SEMANTICS so directories open too; OPEN_REPARSE_POINT
        // so a link is observed itself, never followed. Share all:
        // inspection must not block or be blocked by other holders,
        // except a share=0 lock holder, whose refusal is correct.
        let handle = match open(
            path,
            FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
        ) {
            Ok(handle) => handle,
            Err(e)
                if e.errno == ERROR_FILE_NOT_FOUND || e.errno == ERROR_PATH_NOT_FOUND =>
            {
                return Ok(PathFacts::missing());
            }
            Err(e) => return Err(e),
        };
        inspect_open_handle(handle.0, path)
    }
}
