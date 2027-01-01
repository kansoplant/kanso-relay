//! Windows suspended-child owner (plan v0.5 §2/§4): create the
//! child suspended, assign it to an owned kill-on-close Job
//! Object before it executes, and only then allow resume. This
//! replaces the AgentWorkforce shape (assign after start,
//! leader-only fallback kill, no KILL_ON_JOB_CLOSE).
//! Descendants cannot break away (no BREAKAWAY_OK limit), so
//! terminate/verify cover the whole tree, and closing the job
//! handle — helper death included — kills the tree.

use std::fs::File;
use std::os::windows::io::FromRawHandle;
use std::ptr;

type Handle = *mut core::ffi::c_void;
const HANDLE_FLAG_INHERIT: u32 = 0x1;
const CREATE_SUSPENDED: u32 = 0x4;
const CREATE_UNICODE_ENVIRONMENT: u32 = 0x400;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
const STARTF_USESTDHANDLES: u32 = 0x100;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
const JOB_BASIC_ACCOUNTING: u32 = 1;
const JOB_EXTENDED_LIMIT: u32 = 9;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
const WAIT_OBJECT_0: u32 = 0;
const STILL_ACTIVE: u32 = 259;

#[repr(C)]
#[derive(Default)]
struct SecurityAttributes {
    length: u32,
    descriptor: *mut core::ffi::c_void,
    inherit: i32,
}

#[repr(C)]
#[derive(Default)]
struct StartupInfo {
    cb: u32, reserved: *mut u16, desktop: *mut u16, title: *mut u16,
    x: u32, y: u32, x_size: u32, y_size: u32,
    x_count_chars: u32, y_count_chars: u32, fill_attribute: u32,
    flags: u32, show_window: u16, reserved2_count: u16,
    reserved2: *mut u8,
    std_input: Handle, std_output: Handle, std_error: Handle,
}

#[repr(C)]
struct StartupInfoEx {
    startup: StartupInfo,
    attribute_list: *mut core::ffi::c_void,
}

#[repr(C)]
#[derive(Default)]
struct ProcessInformation {
    process: Handle, thread: Handle, process_id: u32, thread_id: u32,
}

#[repr(C)]
#[derive(Default)]
struct BasicLimitInformation {
    per_process_user_time: i64, per_job_user_time: i64,
    limit_flags: u32, minimum_working_set: usize,
    maximum_working_set: usize, active_process_limit: u32,
    affinity: usize, priority_class: u32, scheduling_class: u32,
}

#[repr(C)]
#[derive(Default)]
struct ExtendedLimitInformation {
    basic: BasicLimitInformation,
    io_read_ops: u64, io_write_ops: u64, io_other_ops: u64,
    io_read_bytes: u64, io_write_bytes: u64, io_other_bytes: u64,
    process_memory_limit: usize, job_memory_limit: usize,
    peak_process_memory: usize, peak_job_memory: usize,
}

#[repr(C)]
#[derive(Default)]
struct BasicAccountingInformation {
    total_user_time: i64, total_kernel_time: i64,
    period_user_time: i64, period_kernel_time: i64,
    page_faults: u32, total_processes: u32,
    active_processes: u32, terminated_processes: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attrs: *mut SecurityAttributes, name: *const u16) -> Handle;
    fn SetInformationJobObject(
        job: Handle, class: u32, info: *mut core::ffi::c_void, len: u32,
    ) -> i32;
    fn QueryInformationJobObject(
        job: Handle, class: u32, info: *mut core::ffi::c_void,
        len: u32, returned: *mut u32,
    ) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn IsProcessInJob(process: Handle, job: Handle, result: *mut i32) -> i32;
    fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
    fn CreatePipe(
        read: *mut Handle, write: *mut Handle,
        attrs: *mut SecurityAttributes, size: u32,
    ) -> i32;
    fn SetHandleInformation(handle: Handle, mask: u32, flags: u32) -> i32;
    fn InitializeProcThreadAttributeList(
        list: *mut core::ffi::c_void, count: u32, flags: u32, size: *mut usize,
    ) -> i32;
    fn UpdateProcThreadAttribute(
        list: *mut core::ffi::c_void, flags: u32, attribute: usize,
        value: *mut core::ffi::c_void, size: usize,
        previous: *mut core::ffi::c_void, returned: *mut usize,
    ) -> i32;
    fn DeleteProcThreadAttributeList(list: *mut core::ffi::c_void);
    fn CreateProcessW(
        application: *const u16, command_line: *mut u16,
        process_attrs: *mut SecurityAttributes,
        thread_attrs: *mut SecurityAttributes, inherit: i32,
        flags: u32, environment: *mut core::ffi::c_void,
        current_dir: *const u16, startup: *mut StartupInfoEx,
        process_info: *mut ProcessInformation,
    ) -> i32;
    fn ResumeThread(thread: Handle) -> u32;
    fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
    fn WaitForSingleObject(handle: Handle, millis: u32) -> u32;
    fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
    fn GetProcessTimes(
        process: Handle, creation: *mut [u32; 2], exit: *mut [u32; 2],
        kernel: *mut [u32; 2], user: *mut [u32; 2],
    ) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
    fn GetLastError() -> u32;
}

fn wide(text: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(text).encode_wide().chain([0]).collect()
}

fn errno() -> i64 {
    (unsafe { GetLastError() }) as i64
}

struct Owned(Handle);
impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CloseHandle(self.0) };
        }
    }
}

/// One owned child tree. Dropping closes the job handle, which
/// kills every process still in the job (kill-on-close).
pub struct SpawnedChild {
    pub pid: u32,
    pub creation_identity: String,
    pub stdin: Option<File>,
    pub stdout: Option<File>,
    pub stderr: Option<File>,
    job: Owned,
    process: Owned,
    thread: Owned,
    resumed: bool,
}

fn make_pipe() -> Result<(Owned, Owned), i64> {
    let mut attrs = SecurityAttributes {
        length: std::mem::size_of::<SecurityAttributes>() as u32,
        descriptor: ptr::null_mut(),
        inherit: 1,
    };
    let (mut read, mut write) = (ptr::null_mut(), ptr::null_mut());
    if unsafe { CreatePipe(&mut read, &mut write, &mut attrs, 0) } == 0 {
        return Err(errno());
    }
    Ok((Owned(read), Owned(write)))
}

fn non_inheritable(handle: Handle) -> Result<(), i64> {
    if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } == 0 {
        return Err(errno());
    }
    Ok(())
}

/// Spawn `executable` suspended inside a fresh kill-on-close job.
/// Returns only after assignment is verified; the child has not
/// executed a single instruction yet. Any failure kills the
/// suspended child before returning — never a running orphan.
pub fn spawn_suspended(
    executable: &str,
    command_line: &str,
    environment_block: &[u16],
    cwd: &str,
) -> Result<SpawnedChild, (String, i64)> {
    let fail = |op: &str| (format!("win32:{op}"), errno());
    // Job first, kill-on-close set before any process exists.
    let job = Owned(unsafe { CreateJobObjectW(ptr::null_mut(), ptr::null()) });
    if job.0.is_null() {
        return Err(fail("CreateJobObjectW"));
    }
    let mut limits = ExtendedLimitInformation::default();
    limits.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if unsafe {
        SetInformationJobObject(
            job.0, JOB_EXTENDED_LIMIT,
            &mut limits as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<ExtendedLimitInformation>() as u32,
        )
    } == 0
    {
        return Err(fail("SetInformationJobObject"));
    }
    // Pipes: child ends inheritable, parent ends not.
    let (stdin_read, stdin_write) = make_pipe().map_err(|e| ("win32:CreatePipe".into(), e))?;
    let (stdout_read, stdout_write) = make_pipe().map_err(|e| ("win32:CreatePipe".into(), e))?;
    let (stderr_read, stderr_write) = make_pipe().map_err(|e| ("win32:CreatePipe".into(), e))?;
    for parent_end in [stdin_write.0, stdout_read.0, stderr_read.0] {
        non_inheritable(parent_end).map_err(|e| ("win32:SetHandleInformation".into(), e))?;
    }
    // Inherit exactly the three child stdio handles, nothing else.
    let mut attr_size: usize = 0;
    unsafe {
        InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut attr_size);
    }
    let mut attr_storage = vec![0u8; attr_size];
    let attr_list = attr_storage.as_mut_ptr() as *mut core::ffi::c_void;
    if unsafe { InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_size) } == 0 {
        return Err(fail("InitializeProcThreadAttributeList"));
    }
    let child_handles = [stdin_read.0, stdout_write.0, stderr_write.0];
    let updated = unsafe {
        UpdateProcThreadAttribute(
            attr_list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            child_handles.as_ptr() as *mut core::ffi::c_void,
            std::mem::size_of_val(&child_handles),
            ptr::null_mut(), ptr::null_mut(),
        )
    };
    if updated == 0 {
        let err = fail("UpdateProcThreadAttribute");
        unsafe { DeleteProcThreadAttributeList(attr_list) };
        return Err(err);
    }
    let mut startup = StartupInfoEx {
        startup: StartupInfo {
            cb: std::mem::size_of::<StartupInfoEx>() as u32,
            flags: STARTF_USESTDHANDLES,
            std_input: stdin_read.0,
            std_output: stdout_write.0,
            std_error: stderr_write.0,
            ..Default::default()
        },
        attribute_list: attr_list,
    };
    let application = wide(executable);
    let mut command = wide(command_line);
    let directory = wide(cwd);
    let mut info = ProcessInformation::default();
    let created = unsafe {
        CreateProcessW(
            application.as_ptr(), command.as_mut_ptr(),
            ptr::null_mut(), ptr::null_mut(), 1,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
                | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
            environment_block.as_ptr() as *mut core::ffi::c_void,
            directory.as_ptr(), &mut startup, &mut info,
        )
    };
    let create_errno = errno();
    unsafe { DeleteProcThreadAttributeList(attr_list) };
    if created == 0 {
        return Err(("win32:CreateProcessW".into(), create_errno));
    }
    let process = Owned(info.process);
    let thread = Owned(info.thread);
    // Child ends are the child's now; close our copies so EOF
    // propagates when the tree exits.
    drop(stdin_read);
    drop(stdout_write);
    drop(stderr_write);
    // Assign BEFORE resume, then verify membership. Failure
    // terminates the still-suspended child; it never runs
    // outside the job.
    let mut in_job: i32 = 0;
    let assigned = unsafe { AssignProcessToJobObject(job.0, process.0) } != 0
        && unsafe { IsProcessInJob(process.0, job.0, &mut in_job) } != 0
        && in_job != 0;
    if !assigned {
        let err = fail("AssignProcessToJobObject");
        unsafe { TerminateProcess(process.0, 1) };
        unsafe { WaitForSingleObject(process.0, 10_000) };
        return Err(err);
    }
    // Creation identity in the verifyProcess format: FILETIME
    // high then low, 16 lowercase hex chars.
    let (mut creation, mut exit, mut kernel, mut user) =
        ([0u32; 2], [0u32; 2], [0u32; 2], [0u32; 2]);
    if unsafe {
        GetProcessTimes(process.0, &mut creation, &mut exit, &mut kernel, &mut user)
    } == 0
    {
        let err = fail("GetProcessTimes");
        unsafe { TerminateJobObject(job.0, 1) };
        return Err(err);
    }
    // File takes ownership of the raw handle; forget the
    // Owned wrapper so it does not close it a second time.
    let to_file = |owned: Owned| {
        let raw = owned.0;
        std::mem::forget(owned);
        unsafe { File::from_raw_handle(raw) }
    };
    let stdin = to_file(stdin_write);
    let stdout = to_file(stdout_read);
    let stderr = to_file(stderr_read);
    Ok(SpawnedChild {
        pid: info.process_id,
        creation_identity: format!("{:08x}{:08x}", creation[1], creation[0]),
        stdin: Some(stdin),
        stdout: Some(stdout),
        stderr: Some(stderr),
        job,
        process,
        thread,
        resumed: false,
    })
}

impl SpawnedChild {
    /// First execution. Exactly once; a second call is refused.
    pub fn resume(&mut self) -> Result<(), (String, i64)> {
        if self.resumed {
            return Err(("already_resumed".into(), 0));
        }
        let previous = unsafe { ResumeThread(self.thread.0) };
        if previous == u32::MAX {
            return Err(("win32:ResumeThread".into(), errno()));
        }
        self.resumed = true;
        Ok(())
    }

    /// Kill the whole tree, descendants included.
    pub fn terminate_tree(&self) -> Result<(), (String, i64)> {
        if unsafe { TerminateJobObject(self.job.0, 1) } == 0 {
            return Err(("win32:TerminateJobObject".into(), errno()));
        }
        Ok(())
    }

    /// Raw leader handle for the exit-watcher thread; owned
    /// here, the watcher only waits on it.
    pub fn leader_handle(&self) -> usize {
        self.process.0 as usize
    }

    /// Block until the leader exits; returns its exit code.
    pub fn wait_leader(handle: usize) -> Option<u32> {
        let process = handle as Handle;
        if unsafe { WaitForSingleObject(process, u32::MAX) } != WAIT_OBJECT_0 {
            return None;
        }
        let mut code = STILL_ACTIVE;
        if unsafe { GetExitCodeProcess(process, &mut code) } == 0 {
            return None;
        }
        Some(code)
    }

    /// Leader exit code once the leader has exited.
    pub fn leader_exit_code(&self) -> Option<u32> {
        if unsafe { WaitForSingleObject(self.process.0, 0) } != WAIT_OBJECT_0 {
            return None;
        }
        let mut code = STILL_ACTIVE;
        if unsafe { GetExitCodeProcess(self.process.0, &mut code) } == 0 {
            return None;
        }
        Some(code)
    }

    /// Proven tree exit: leader exited AND the job is empty.
    /// Leader exit alone never proves descendants are gone.
    pub fn verify_exit(&self) -> bool {
        if self.leader_exit_code().is_none() {
            return false;
        }
        let mut accounting = BasicAccountingInformation::default();
        let queried = unsafe {
            QueryInformationJobObject(
                self.job.0, JOB_BASIC_ACCOUNTING,
                &mut accounting as *mut _ as *mut core::ffi::c_void,
                std::mem::size_of::<BasicAccountingInformation>() as u32,
                ptr::null_mut(),
            )
        };
        queried != 0 && accounting.active_processes == 0
    }
}
