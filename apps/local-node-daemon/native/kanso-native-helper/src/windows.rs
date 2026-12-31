//! Windows durability primitives (NativeWindowsPrimitives surface).
//! Handle-based Win32 only, no path-based shell tools. On non-Windows
//! every operation fails closed with `native_unavailable` so Linux
//! builds/tests can never manufacture a Windows durability claim.

#[derive(Debug)]
pub struct PrimitiveError {
    pub code: String,
    pub errno: i64,
}

impl PrimitiveError {
    pub fn unavailable(operation: &str) -> Self {
        PrimitiveError {
            code: format!("native_unavailable:{operation}"),
            errno: 0,
        }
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

/// Handle inspection is not implemented to the contract surface
/// (ADS enumeration, handle-observed ACL/owner/protected-DACL,
/// persistent LockFileEx, anchor lifecycle). Until it is, every
/// inspection is explicitly unknown/unavailable — never a
/// clean-looking successful result for unobserved properties. An
/// empty alternateDataStreams list would read as "absent", so no
/// such success is emitted on any platform.
pub fn inspect_by_handle(_path: &str) -> PrimitiveResult<()> {
    Err(PrimitiveError {
        code: "inspection_unknown:inspectByHandle".to_string(),
        errno: 0,
    })
}
#[cfg(not(windows))]
pub fn append_write_through(_path: &str, _bytes: &[u8]) -> PrimitiveResult<()> {
    Err(PrimitiveError::unavailable("openAppendWriteThrough"))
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
mod imp {
    use super::{PrimitiveError, PrimitiveResult, ProcessFacts};
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    type Handle = *mut core::ffi::c_void;
    const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_SHARE_READ: u32 = 0x1;
    const OPEN_EXISTING: u32 = 3;
    const CREATE_NEW: u32 = 1;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_WRITE_THROUGH: u32 = 0x8000_0000;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    #[repr(C)]
    struct SecurityAttributes {
        length: u32,
        security_descriptor: *mut core::ffi::c_void,
        inherit_handle: i32,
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
        fn CreateDirectoryW(
            name: *const u16,
            security: *mut SecurityAttributes,
        ) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
        fn WriteFile(
            handle: Handle,
            buffer: *const u8,
            bytes_to_write: u32,
            bytes_written: *mut u32,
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
        fn GetLastError() -> u32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn QueryFullProcessImageNameW(
            process: Handle,
            flags: u32,
            name: *mut u16,
            size: *mut u32,
        ) -> i32;
        fn GetProcessTimes(
            process: Handle,
            creation: *mut [u32; 2],
            exit: *mut [u32; 2],
            kernel: *mut [u32; 2],
            user: *mut [u32; 2],
        ) -> i32;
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

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(memory: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }

    fn wide(text: &str) -> Vec<u16> {
        OsStr::new(text).encode_wide().chain([0]).collect()
    }

    fn last_error(operation: &str) -> PrimitiveError {
        let errno = unsafe { GetLastError() } as i64;
        PrimitiveError {
            code: format!("win32:{operation}"),
            errno,
        }
    }

    struct OwnedHandle(Handle);
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    fn open(path: &str, access: u32, share: u32, disposition: u32, flags: u32) -> PrimitiveResult<OwnedHandle> {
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

    pub fn append_write_through(path: &str, bytes: &[u8]) -> PrimitiveResult<()> {
        let handle = open(
            path,
            GENERIC_WRITE,
            FILE_SHARE_READ,
            OPEN_EXISTING,
            FILE_FLAG_WRITE_THROUGH | FILE_FLAG_OPEN_REPARSE_POINT,
        )?;
        // FILE_END = 2
        if unsafe { SetFilePointerEx(handle.0, 0, ptr::null_mut(), 2) } == 0 {
            return Err(last_error("SetFilePointerEx"));
        }
        let mut written_total = 0usize;
        while written_total < bytes.len() {
            let mut written = 0u32;
            let ok = unsafe {
                WriteFile(
                    handle.0,
                    bytes[written_total..].as_ptr(),
                    (bytes.len() - written_total) as u32,
                    &mut written,
                    ptr::null_mut(),
                )
            };
            if ok == 0 || written == 0 {
                return Err(last_error("WriteFile"));
            }
            written_total += written as usize;
        }
        if unsafe { FlushFileBuffers(handle.0) } == 0 {
            return Err(last_error("FlushFileBuffers"));
        }
        Ok(())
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

    pub fn create_protected(
        path: &str,
        directory: bool,
        owner_sid: &str,
        allow_system: bool,
    ) -> PrimitiveResult<()> {
        // Protected DACL, owner full control, optional SYSTEM.
        let mut sddl = format!("O:{owner_sid}D:P(A;;FA;;;{owner_sid})");
        if allow_system {
            sddl.push_str("(A;;FA;;;SY)");
        }
        let sddl_wide = wide(&sddl);
        let mut descriptor: *mut core::ffi::c_void = ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_wide.as_ptr(),
                1,
                &mut descriptor,
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(last_error("ConvertStringSecurityDescriptor"));
        }
        let mut attrs = SecurityAttributes {
            length: std::mem::size_of::<SecurityAttributes>() as u32,
            security_descriptor: descriptor,
            inherit_handle: 0,
        };
        let name = wide(path);
        let result = if directory {
            if unsafe { CreateDirectoryW(name.as_ptr(), &mut attrs) } == 0 {
                Err(last_error("CreateDirectoryW"))
            } else {
                Ok(())
            }
        } else {
            let handle = unsafe {
                CreateFileW(
                    name.as_ptr(),
                    GENERIC_WRITE,
                    0,
                    &mut attrs,
                    CREATE_NEW,
                    FILE_FLAG_OPEN_REPARSE_POINT,
                    ptr::null_mut(),
                )
            };
            if handle == INVALID_HANDLE_VALUE {
                Err(last_error("CreateFileW(CREATE_NEW)"))
            } else {
                unsafe { CloseHandle(handle) };
                Ok(())
            }
        };
        unsafe { LocalFree(descriptor) };
        result
    }

    /// Exact process identity: pid + creation time + image path.
    /// A recycled pid never matches a previously recorded identity.
    pub fn verify_process(pid: u32) -> PrimitiveResult<ProcessFacts> {
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return Err(last_error("OpenProcess"));
        }
        let process = OwnedHandle(process);
        let mut creation = [0u32; 2];
        let mut exit = [0u32; 2];
        let mut kernel = [0u32; 2];
        let mut user = [0u32; 2];
        if unsafe {
            GetProcessTimes(process.0, &mut creation, &mut exit, &mut kernel, &mut user)
        } == 0
        {
            return Err(last_error("GetProcessTimes"));
        }
        let mut buffer = vec![0u16; 1024];
        let mut size = buffer.len() as u32;
        if unsafe {
            QueryFullProcessImageNameW(process.0, 0, buffer.as_mut_ptr(), &mut size)
        } == 0
        {
            return Err(last_error("QueryFullProcessImageNameW"));
        }
        let image = String::from_utf16_lossy(&buffer[..size as usize]);
        // FILETIME creation stamp as observed; JS compares it
        // exactly against the registered expected process.
        let start_time = format!("{:08x}{:08x}", creation[1], creation[0]);
        Ok(ProcessFacts {
            pid,
            identity: format!("{pid}:{start_time}:{image}"),
            start_time,
            executable: image,
        })
    }
}

#[cfg(windows)]
pub use imp::{
    append_write_through, create_protected, move_replace, verify_process,
};
