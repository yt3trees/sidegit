use std::collections::HashMap;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{LazyLock, Mutex};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject,
};

// Git starts helpers such as git-remote-https. A job targets just this
// invocation and its descendants, without relying on a reusable process ID.
static JOBS: LazyLock<Mutex<HashMap<u32, OwnedHandle>>> = LazyLock::new(Mutex::default);
static NEXT_ID: AtomicU32 = AtomicU32::new(1);
pub const CANCELLED: u32 = 0xC000013A;

pub struct Job(pub u32);

impl Job {
    pub fn attach(child: &tokio::process::Child) -> io::Result<Self> {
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
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        JOBS.lock().unwrap().insert(id, handle);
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

pub fn cancel(id: u32) -> io::Result<()> {
    let jobs = JOBS.lock().unwrap();
    if let Some(handle) = jobs.get(&id) {
        // SAFETY: the guard holds the handle open until termination is requested.
        if unsafe { TerminateJobObject(handle.as_raw_handle(), CANCELLED) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_only_the_selected_git_job() {
        tauri::async_runtime::block_on(async {
            let spawn = || {
                tokio::process::Command::new("git")
                    .args(["hash-object", "--stdin"])
                    .kill_on_drop(true)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .unwrap()
            };
            let mut first = spawn();
            let mut second = spawn();
            let _input = first.stdin.take().unwrap();
            let job = Job::attach(&first).unwrap();
            let _other = Job::attach(&second).unwrap();
            cancel(job.0).unwrap();
            let status = tokio::time::timeout(std::time::Duration::from_secs(5), first.wait())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(status.code(), Some(CANCELLED as i32));
            assert!(second.try_wait().unwrap().is_none());
            assert!(second.wait().await.unwrap().success());
        });
    }
}
