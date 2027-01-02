//! Creation-order contract for the suspended child owner
//! (ADR-0052). Job membership is part of process creation
//! itself — `PROC_THREAD_ATTRIBUTE_JOB_LIST` alongside the
//! handle list — never a separate assign step after
//! `CreateProcessW`: a helper dying between create and a
//! post-create assign would leave a suspended child outside
//! the kill-on-close job with no receipt to reconcile. With
//! the job list in the startup attributes there is no such
//! window at any fault boundary:
//!   - before creation: no child exists;
//!   - during/after creation, before the receipt: the child
//!     is already in the job, so helper death closes the job
//!     handle and kill-on-close terminates the suspended tree;
//!   - after the receipt: the supervisor holds pid/identity
//!     and the same kill-on-close guarantee.
//! `windows_child::spawn_suspended` implements exactly these
//! steps in this order; the plan lives here, platform-free, so
//! the ordering invariant is testable on every platform. The
//! real fault-boundary behaviour (helper killed at each step)
//! is Windows qualification evidence.

/// Startup attribute: inherit exactly the listed handles.
pub const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
/// Startup attribute: create the process inside the listed
/// job(s) atomically with creation (Windows 10+ baseline).
/// Unsupported baselines fail at `UpdateProcThreadAttribute`
/// before any process exists — fail closed, never a
/// post-create assign or leader-only fallback.
pub const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000d;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreationStep {
    /// Fresh unnamed job, kill-on-close set, no breakaway.
    CreateKillOnCloseJob,
    /// Attribute list carries HANDLE_LIST (stdio only) and
    /// JOB_LIST (the job above) together.
    BuildStartupAttributes,
    /// CreateProcessW CREATE_SUSPENDED with those attributes:
    /// job membership begins at creation, before execution.
    CreateSuspendedInJob,
    /// IsProcessInJob verification of the created process.
    VerifyJobMembership,
    /// Creation receipt (pid + creation identity) reported.
    ReportReceipt,
}

pub const CREATION_STEPS: [CreationStep; 5] = [
    CreationStep::CreateKillOnCloseJob,
    CreationStep::BuildStartupAttributes,
    CreationStep::CreateSuspendedInJob,
    CreationStep::VerifyJobMembership,
    CreationStep::ReportReceipt,
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_membership_is_atomic_with_creation() {
        // The attribute values are the Win32 constants; a typo
        // here silently reopens the assign-after-create window.
        assert_eq!(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, 0x0002_0002);
        assert_eq!(PROC_THREAD_ATTRIBUTE_JOB_LIST, 0x0002_000d);
        // Ordering: attributes (carrying the job list) are
        // built before creation, membership is verified after
        // creation, and the receipt is reported only after
        // verification. There is no assign-after-create step.
        let pos = |step| CREATION_STEPS.iter().position(|s| *s == step);
        assert!(pos(CreationStep::CreateKillOnCloseJob)
            < pos(CreationStep::BuildStartupAttributes));
        assert!(pos(CreationStep::BuildStartupAttributes)
            < pos(CreationStep::CreateSuspendedInJob));
        assert!(pos(CreationStep::CreateSuspendedInJob)
            < pos(CreationStep::VerifyJobMembership));
        assert!(pos(CreationStep::VerifyJobMembership)
            < pos(CreationStep::ReportReceipt));
    }
}
