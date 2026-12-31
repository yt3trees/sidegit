use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{LazyLock, Mutex};

#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject,
};

// Git starts helpers such as git-remote-https. On Windows a job object and on
// Unix a dedicated process group target just this invocation and its descendants.
#[cfg(windows)]
struct Entry {
    handle: OwnedHandle,
    cancelled: bool,
}

#[cfg(unix)]
struct Entry {
    pid: u32,
    cancelled: bool,
}

static JOBS: LazyLock<Mutex<HashMap<u32, Entry>>> = LazyLock::new(Mutex::default);
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

#[cfg(windows)]
pub const CANCELLED: u32 = 0xC000013A;

pub fn configure_command(cmd: &mut tokio::process::Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = cmd;
}

pub struct Job(pub u32);

impl Job {
    pub fn attach(child: &tokio::process::Child) -> io::Result<Self> {
        #[cfg(windows)]
        let entry = {
            let process = child.raw_handle().ok_or(io::ErrorKind::NotFound)?;
            // SAFETY: the unnamed job handle is uniquely owned here. The child
            // retains its process handle for the duration of this call.
            let handle = unsafe {
                let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if raw.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let owned = OwnedHandle::from_raw_handle(raw);
                if AssignProcessToJobObject(raw, process) == 0 {
                    return Err(io::Error::last_os_error());
                }
                owned
            };
            Entry {
                handle,
                cancelled: false,
            }
        };
        #[cfg(unix)]
        let entry = {
            let pid = child.id().ok_or(io::ErrorKind::NotFound)?;
            Entry {
                pid,
                cancelled: false,
            }
        };
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        JOBS.lock().unwrap().insert(id, entry);
        Ok(Self(id))
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        JOBS.lock().unwrap().remove(&self.0);
    }
}

pub fn active() -> bool {
    !JOBS.lock().unwrap().is_empty()
}

pub fn was_cancelled(id: u32) -> bool {
    JOBS.lock().unwrap().get(&id).is_some_and(|e| e.cancelled)
}

pub fn cancel(id: u32) -> io::Result<()> {
    let mut jobs = JOBS.lock().unwrap();
    if let Some(entry) = jobs.get_mut(&id) {
        entry.cancelled = true;
        #[cfg(windows)]
        {
            // SAFETY: the guard holds the handle open until termination is requested.
            if unsafe { TerminateJobObject(entry.handle.as_raw_handle(), CANCELLED) } == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        #[cfg(unix)]
        {
            let pid = libc::pid_t::try_from(entry.pid).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "invalid process group id")
            })?;
            // SAFETY: configure_command puts the child in its own process group
            // (pgid == pid), and Job is dropped only after wait finishes.
            let rc = unsafe { libc::kill(-pid, libc::SIGKILL) };
            if rc != 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() != Some(libc::ESRCH) {
                    return Err(err);
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn cancel_only_the_selected_git_job() {
        tauri::async_runtime::block_on(async {
            let spawn = || {
                let mut cmd = tokio::process::Command::new("git");
                cmd.args(["hash-object", "--stdin"])
                    .kill_on_drop(true)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null());
                configure_command(&mut cmd);
                cmd.spawn().unwrap()
            };
            let mut first = spawn();
            let mut second = spawn();
            let _input = first.stdin.take().unwrap();
            let job = Job::attach(&first).unwrap();
            let other = Job::attach(&second).unwrap();
            assert!(!was_cancelled(job.0));
            cancel(job.0).unwrap();
            assert!(was_cancelled(job.0));
            assert!(!was_cancelled(other.0));
            let status = tokio::time::timeout(std::time::Duration::from_secs(5), first.wait())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(status.code(), Some(CANCELLED as i32));
            assert!(second.try_wait().unwrap().is_none());
            assert!(second.wait().await.unwrap().success());
        });
    }

    #[cfg(unix)]
    #[test]
    fn cancel_only_the_selected_git_job() {
        use std::os::unix::process::ExitStatusExt;
        tauri::async_runtime::block_on(async {
            let spawn = || {
                let mut cmd = tokio::process::Command::new("git");
                cmd.args(["hash-object", "--stdin"])
                    .kill_on_drop(true)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null());
                configure_command(&mut cmd);
                cmd.spawn().unwrap()
            };
            let mut first = spawn();
            let mut second = spawn();
            let _input = first.stdin.take().unwrap();
            let job = Job::attach(&first).unwrap();
            let other = Job::attach(&second).unwrap();
            assert!(!was_cancelled(job.0));
            cancel(job.0).unwrap();
            assert!(was_cancelled(job.0));
            assert!(!was_cancelled(other.0));
            let status = tokio::time::timeout(std::time::Duration::from_secs(5), first.wait())
                .await
                .unwrap()
                .unwrap();
            assert!(!status.success());
            assert_eq!(status.signal(), Some(libc::SIGKILL));
            assert!(second.try_wait().unwrap().is_none());
            assert!(second.wait().await.unwrap().success());
        });
    }
}
