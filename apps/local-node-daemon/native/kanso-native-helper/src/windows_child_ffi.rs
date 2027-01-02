//! Win32 FFI surface for the suspended-child owner: types,
//! constants and kernel32 declarations only, no logic. Split
//! from `windows_child` (ES-21) so the creation logic stays
//! reviewable under the file ceiling. There is deliberately
//! no `AssignProcessToJobObject` declaration: job membership
//! is atomic with creation via the job-list startup
//! attribute (child_creation.rs), so no code here can
//! reintroduce assign-after-create.

pub(crate) type Handle = *mut core::ffi::c_void;
pub(crate) const HANDLE_FLAG_INHERIT: u32 = 0x1;
pub(crate) const CREATE_SUSPENDED: u32 = 0x4;
pub(crate) const CREATE_UNICODE_ENVIRONMENT: u32 = 0x400;
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub(crate) const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
pub(crate) const STARTF_USESTDHANDLES: u32 = 0x100;
pub(crate) const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
pub(crate) const JOB_BASIC_ACCOUNTING: u32 = 1;
pub(crate) const JOB_EXTENDED_LIMIT: u32 = 9;
pub(crate) const WAIT_OBJECT_0: u32 = 0;
pub(crate) const STILL_ACTIVE: u32 = 259;

#[repr(C)]
#[derive(Default)]
pub(crate) struct SecurityAttributes {
    pub(crate) length: u32,
    pub(crate) descriptor: *mut core::ffi::c_void,
    pub(crate) inherit: i32,
}

#[repr(C)]
#[derive(Default)]
pub(crate) struct StartupInfo {
    pub(crate) cb: u32,
    pub(crate) reserved: *mut u16,
    pub(crate) desktop: *mut u16,
    pub(crate) title: *mut u16,
    pub(crate) x: u32,
    pub(crate) y: u32,
    pub(crate) x_size: u32,
    pub(crate) y_size: u32,
    pub(crate) x_count_chars: u32,
    pub(crate) y_count_chars: u32,
    pub(crate) fill_attribute: u32,
    pub(crate) flags: u32,
    pub(crate) show_window: u16,
    pub(crate) reserved2_count: u16,
    pub(crate) reserved2: *mut u8,
    pub(crate) std_input: Handle,
    pub(crate) std_output: Handle,
    pub(crate) std_error: Handle,
}

#[repr(C)]
pub(crate) struct StartupInfoEx {
    pub(crate) startup: StartupInfo,
    pub(crate) attribute_list: *mut core::ffi::c_void,
}

#[repr(C)]
#[derive(Default)]
pub(crate) struct ProcessInformation {
    pub(crate) process: Handle,
    pub(crate) thread: Handle,
    pub(crate) process_id: u32,
    pub(crate) thread_id: u32,
}

#[repr(C)]
#[derive(Default)]
pub(crate) struct BasicLimitInformation {
    pub(crate) per_process_user_time: i64,
    pub(crate) per_job_user_time: i64,
    pub(crate) limit_flags: u32,
    pub(crate) minimum_working_set: usize,
    pub(crate) maximum_working_set: usize,
    pub(crate) active_process_limit: u32,
    pub(crate) affinity: usize,
    pub(crate) priority_class: u32,
    pub(crate) scheduling_class: u32,
}

#[repr(C)]
#[derive(Default)]
pub(crate) struct ExtendedLimitInformation {
    pub(crate) basic: BasicLimitInformation,
    pub(crate) io_read_ops: u64,
    pub(crate) io_write_ops: u64,
    pub(crate) io_other_ops: u64,
    pub(crate) io_read_bytes: u64,
    pub(crate) io_write_bytes: u64,
    pub(crate) io_other_bytes: u64,
    pub(crate) process_memory_limit: usize,
    pub(crate) job_memory_limit: usize,
    pub(crate) peak_process_memory: usize,
    pub(crate) peak_job_memory: usize,
}

#[repr(C)]
#[derive(Default)]
pub(crate) struct BasicAccountingInformation {
    pub(crate) total_user_time: i64,
    pub(crate) total_kernel_time: i64,
    pub(crate) period_user_time: i64,
    pub(crate) period_kernel_time: i64,
    pub(crate) page_faults: u32,
    pub(crate) total_processes: u32,
    pub(crate) active_processes: u32,
    pub(crate) terminated_processes: u32,
}

#[link(name = "kernel32")]
extern "system" {
    pub(crate) fn CreateJobObjectW(
        attrs: *mut SecurityAttributes, name: *const u16,
    ) -> Handle;
    pub(crate) fn SetInformationJobObject(
        job: Handle, class: u32, info: *mut core::ffi::c_void, len: u32,
    ) -> i32;
    pub(crate) fn QueryInformationJobObject(
        job: Handle, class: u32, info: *mut core::ffi::c_void,
        len: u32, returned: *mut u32,
    ) -> i32;
    pub(crate) fn IsProcessInJob(
        process: Handle, job: Handle, result: *mut i32,
    ) -> i32;
    pub(crate) fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
    pub(crate) fn CreatePipe(
        read: *mut Handle, write: *mut Handle,
        attrs: *mut SecurityAttributes, size: u32,
    ) -> i32;
    pub(crate) fn SetHandleInformation(
        handle: Handle, mask: u32, flags: u32,
    ) -> i32;
    pub(crate) fn InitializeProcThreadAttributeList(
        list: *mut core::ffi::c_void, count: u32, flags: u32,
        size: *mut usize,
    ) -> i32;
    pub(crate) fn UpdateProcThreadAttribute(
        list: *mut core::ffi::c_void, flags: u32, attribute: usize,
        value: *mut core::ffi::c_void, size: usize,
        previous: *mut core::ffi::c_void, returned: *mut usize,
    ) -> i32;
    pub(crate) fn DeleteProcThreadAttributeList(
        list: *mut core::ffi::c_void,
    );
    pub(crate) fn CreateProcessW(
        application: *const u16, command_line: *mut u16,
        process_attrs: *mut SecurityAttributes,
        thread_attrs: *mut SecurityAttributes, inherit: i32,
        flags: u32, environment: *mut core::ffi::c_void,
        current_dir: *const u16, startup: *mut StartupInfoEx,
        process_info: *mut ProcessInformation,
    ) -> i32;
    pub(crate) fn ResumeThread(thread: Handle) -> u32;
    pub(crate) fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
    pub(crate) fn WaitForSingleObject(handle: Handle, millis: u32) -> u32;
    pub(crate) fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
    pub(crate) fn GetProcessTimes(
        process: Handle, creation: *mut [u32; 2], exit: *mut [u32; 2],
        kernel: *mut [u32; 2], user: *mut [u32; 2],
    ) -> i32;
    pub(crate) fn OpenProcess(
        access: u32, inherit: i32, process_id: u32,
    ) -> Handle;
    pub(crate) fn CloseHandle(handle: Handle) -> i32;
    pub(crate) fn GetLastError() -> u32;
}

pub(crate) fn wide(text: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(text).encode_wide().chain([0]).collect()
}

pub(crate) fn errno() -> i64 {
    (unsafe { GetLastError() }) as i64
}

/// Owned kernel handle: closing on drop. For the job handle
/// that close is the kill-on-close trigger.
pub(crate) struct Owned(pub(crate) Handle);
impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CloseHandle(self.0) };
        }
    }
}
