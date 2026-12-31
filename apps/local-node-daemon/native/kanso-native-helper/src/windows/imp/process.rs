//! Exact process observation for the Codex seam (pid + creation
//! time + image). Environment provenance is not observed here.

use super::{last_error, Handle, OwnedHandle};
use crate::windows::{PrimitiveResult, ProcessFacts};

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

#[link(name = "kernel32")]
extern "system" {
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
    if unsafe { GetProcessTimes(process.0, &mut creation, &mut exit, &mut kernel, &mut user) }
        == 0
    {
        return Err(last_error("GetProcessTimes"));
    }
    let mut buffer = vec![0u16; 1024];
    let mut size = buffer.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process.0, 0, buffer.as_mut_ptr(), &mut size) } == 0 {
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
