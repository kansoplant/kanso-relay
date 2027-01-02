//! Windows suspended-child owner (plan v0.5 §2/§4): create the
//! child suspended inside an owned kill-on-close Job Object,
//! job membership atomic with creation
//! (PROC_THREAD_ATTRIBUTE_JOB_LIST, child_creation.rs), and
//! only then allow resume. This replaces the AgentWorkforce
//! shape (assign after start, leader-only fallback kill, no
//! KILL_ON_JOB_CLOSE) and the first KANSO shape (assign after
//! create): helper death at any point — before creation,
//! between creation and receipt, or after — leaves no child
//! outside the job, because membership begins at creation and
//! closing the job handle kills the tree. Descendants cannot
//! break away (no BREAKAWAY_OK limit), so terminate/verify
//! cover the whole tree.

use crate::child_creation::{
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
};
use crate::windows_child_ffi::*;
use std::fs::File;
use std::os::windows::io::FromRawHandle;
use std::ptr;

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

/// Spawn `executable` suspended inside a fresh kill-on-close
/// job, membership atomic with creation. Returns only after
/// membership is verified; the child has not executed a
/// single instruction yet. Any failure before creation leaves
/// no process; any failure after creation terminates the
/// still-suspended tree through the job it already belongs
/// to — never a running or suspended orphan outside the job.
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
    // Startup attributes, built before creation: inherit
    // exactly the three child stdio handles, and create the
    // process inside the job atomically. A baseline without
    // JOB_LIST support refuses here, before any process
    // exists — no assign-after-create fallback.
    let mut attr_size: usize = 0;
    unsafe {
        InitializeProcThreadAttributeList(ptr::null_mut(), 2, 0, &mut attr_size);
    }
    let mut attr_storage = vec![0u8; attr_size];
    let attr_list = attr_storage.as_mut_ptr() as *mut core::ffi::c_void;
    if unsafe { InitializeProcThreadAttributeList(attr_list, 2, 0, &mut attr_size) } == 0 {
        return Err(fail("InitializeProcThreadAttributeList"));
    }
    let child_handles = [stdin_read.0, stdout_write.0, stderr_write.0];
    let job_handles = [job.0];
    let update = |attribute: usize, value: *const Handle, count: usize| unsafe {
        UpdateProcThreadAttribute(
            attr_list, 0, attribute,
            value as *mut core::ffi::c_void,
            count * std::mem::size_of::<Handle>(),
            ptr::null_mut(), ptr::null_mut(),
        )
    };
    if update(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, child_handles.as_ptr(), 3) == 0
        || update(PROC_THREAD_ATTRIBUTE_JOB_LIST, job_handles.as_ptr(), 1) == 0
    {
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
    // Membership began at creation; verify it before the
    // receipt. Failure terminates through the job (and the
    // leader directly as belt-and-braces); the child never
    // runs outside the job.
    let mut in_job: i32 = 0;
    let member = unsafe { IsProcessInJob(process.0, job.0, &mut in_job) } != 0
        && in_job != 0;
    if !member {
        let err = fail("IsProcessInJob");
        unsafe { TerminateJobObject(job.0, 1) };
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

#[cfg(test)]
mod tests {
    use super::*;

    // Real-Windows fault boundary, run by qualification: the
    // suspended child is in the job from creation (verified
    // inside spawn_suspended before any receipt), and closing
    // the job — the helper-death path — kills it without a
    // resume ever happening. A second spawn proves terminate +
    // verify on the same atomic-membership path.
    #[test]
    fn suspended_child_is_in_job_from_creation() {
        let root = std::env::var("SystemRoot").unwrap_or("C:\\Windows".into());
        let exe = format!("{root}\\System32\\cmd.exe");
        let block = crate::child_owner::environment_block(&[]);
        let child = spawn_suspended(
            &exe, &format!("{exe} /c exit 0"), &block, &root,
        ).expect("spawn suspended in job");
        assert!(child.pid > 0);
        assert_eq!(child.creation_identity.len(), 16);
        assert!(!child.verify_exit(), "suspended leader still alive");
        // Helper-death boundary: drop closes the job handle;
        // kill-on-close must terminate the suspended child.
        let pid = child.pid;
        drop(child);
        // PROCESS_QUERY_LIMITED_INFORMATION: the pid must be
        // gone, or exited (a reused pid would be a different
        // process; still-active here means survival).
        const QUERY_LIMITED: u32 = 0x1000;
        for _ in 0..50 {
            let handle = unsafe { OpenProcess(QUERY_LIMITED, 0, pid) };
            if handle.is_null() { break; }
            let mut code = STILL_ACTIVE;
            let queried = unsafe {
                GetExitCodeProcess(handle, &mut code)
            };
            unsafe { CloseHandle(handle) };
            if queried != 0 && code != STILL_ACTIVE { break; }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let handle = unsafe { OpenProcess(QUERY_LIMITED, 0, pid) };
        if !handle.is_null() {
            let mut code = STILL_ACTIVE;
            unsafe { GetExitCodeProcess(handle, &mut code) };
            unsafe { CloseHandle(handle) };
            assert_ne!(code, STILL_ACTIVE,
                "suspended child survived job close");
        }
        let child = spawn_suspended(
            &exe, &format!("{exe} /c exit 0"), &block, &root,
        ).expect("second spawn");
        child.terminate_tree().expect("terminate job");
        for _ in 0..50 {
            if child.verify_exit() { return; }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        panic!("tree exit not proven after terminate");
    }
}
