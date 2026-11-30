use crate::error::AgentError;
use crate::proto::aegis::v1::{NamespaceConfig, SandboxSpec};
use nix::errno::Errno;
use nix::fcntl::OFlag;
use nix::sched::{clone, CloneFlags};
use nix::sys::signal::Signal;
use nix::sys::wait::{waitpid, WaitPidFlag, WaitStatus};
use nix::unistd::{chdir, close, execvpe, pipe2, read, sethostname, write, Pid};
use std::ffi::CString;
use std::os::fd::AsRawFd;

pub fn build_clone_flags(ns: Option<&NamespaceConfig>) -> CloneFlags {
    let Some(cfg) = ns else {
        return CloneFlags::empty();
    };
    let mut flags = CloneFlags::empty();
    if cfg.isolate_pid {
        flags |= CloneFlags::CLONE_NEWPID;
    }
    if cfg.isolate_net {
        flags |= CloneFlags::CLONE_NEWNET;
    }
    if cfg.isolate_mnt {
        flags |= CloneFlags::CLONE_NEWNS;
    }
    if cfg.isolate_uts {
        flags |= CloneFlags::CLONE_NEWUTS;
    }
    if cfg.isolate_ipc {
        flags |= CloneFlags::CLONE_NEWIPC;
    }
    if cfg.isolate_user {
        flags |= CloneFlags::CLONE_NEWUSER;
    }
    flags
}

/// Spawns an isolated sandbox process via `nix::sched::clone` with a pipe barrier.
/// `before_exec(pid)` runs in the parent BEFORE the child invokes `execvpe()`, ensuring
/// `cgroup.procs` attachment takes effect before the workload executes.
pub fn spawn_cloned_sandbox<F>(spec: &SandboxSpec, before_exec: F) -> Result<u32, AgentError>
where
    F: FnOnce(u32) -> Result<(), AgentError>,
{
    if spec.command.is_empty() {
        return Err(AgentError::SandboxSpawn {
            sandbox_id: spec.sandbox_id.clone(),
            reason: "empty command".to_owned(),
        });
    }

    let cmd_cstr = CString::new(spec.command.as_str()).map_err(|_| AgentError::SandboxSpawn {
        sandbox_id: spec.sandbox_id.clone(),
        reason: "command contains interior NUL byte".to_owned(),
    })?;

    let mut argv = Vec::with_capacity(1 + spec.args.len());
    argv.push(cmd_cstr.clone());
    for arg in &spec.args {
        let c_arg = CString::new(arg.as_str()).map_err(|_| AgentError::SandboxSpawn {
            sandbox_id: spec.sandbox_id.clone(),
            reason: "argument contains interior NUL byte".to_owned(),
        })?;
        argv.push(c_arg);
    }

    let mut env_pairs: Vec<(String, String)> = std::env::vars().collect();
    for (k, v) in &spec.env {
        if let Some(existing) = env_pairs.iter_mut().find(|(ek, _)| ek == k) {
            existing.1 = v.clone();
        } else {
            env_pairs.push((k.clone(), v.clone()));
        }
    }
    let mut envp = Vec::with_capacity(env_pairs.len());
    for (k, v) in env_pairs {
        if let Ok(c_env) = CString::new(format!("{k}={v}")) {
            envp.push(c_env);
        }
    }

    let working_dir = if spec.working_dir.is_empty() {
        None
    } else {
        Some(
            CString::new(spec.working_dir.as_str()).map_err(|_| AgentError::SandboxSpawn {
                sandbox_id: spec.sandbox_id.clone(),
                reason: "working_dir contains interior NUL byte".to_owned(),
            })?,
        )
    };

    let flags = build_clone_flags(spec.namespaces.as_ref());
    let uts_hostname = if flags.contains(CloneFlags::CLONE_NEWUTS) {
        let label = if spec.name.is_empty() {
            spec.sandbox_id.as_str()
        } else {
            spec.name.as_str()
        };
        Some(label.to_owned())
    } else {
        None
    };

    let (read_fd, write_fd) = pipe2(OFlag::O_CLOEXEC).map_err(|err| AgentError::SandboxSpawn {
        sandbox_id: spec.sandbox_id.clone(),
        reason: format!("pipe2 failed: {err}"),
    })?;
    let read_raw = read_fd.as_raw_fd();
    let write_raw = write_fd.as_raw_fd();

    let mut stack = vec![0u8; 128 * 1024];

    let child_pid = unsafe {
        clone(
            Box::new(move || {
                let _ = close(write_raw);

                // Wait for parent to write PID into cgroups v2 `cgroup.procs`.
                let mut byte = [0u8; 1];
                loop {
                    match read(read_raw, &mut byte) {
                        Ok(1) => break,
                        Ok(0) => {
                            let _ = close(read_raw);
                            return 126;
                        }
                        Ok(_) => continue,
                        Err(Errno::EINTR) => continue,
                        Err(_) => {
                            let _ = close(read_raw);
                            return 126;
                        }
                    }
                }
                let _ = close(read_raw);

                if let Some(ref wd) = working_dir {
                    if chdir(wd.as_c_str()).is_err() {
                        return 125;
                    }
                }
                if let Some(ref host) = uts_hostname {
                    let _ = sethostname(host);
                }

                let _ = execvpe(&cmd_cstr, &argv, &envp);
                127
            }),
            &mut stack,
            flags,
            Some(Signal::SIGCHLD as i32),
        )
    }
    .map_err(|err| AgentError::SandboxSpawn {
        sandbox_id: spec.sandbox_id.clone(),
        reason: format!("nix::sched::clone failed: {err}"),
    })?;

    drop(read_fd);
    let pid_u32 = u32::try_from(child_pid.as_raw()).unwrap_or(0);

    if let Err(err) = before_exec(pid_u32) {
        let _ = nix::sys::signal::kill(child_pid, Signal::SIGKILL);
        drop(write_fd);
        let _ = waitpid(child_pid, None);
        return Err(err);
    }

    // Release pre-exec barrier so child executes workload inside attached cgroup.
    let _ = write(&write_fd, &[1u8]);
    drop(write_fd);

    Ok(pid_u32)
}

#[derive(Debug, Clone, Copy)]
pub enum ReapedStatus {
    Exited(i32),
    Signaled(i32),
}

/// Non-blocking waitpid(-1, WNOHANG) reaping all exited sandbox/grandchild zombies.
pub fn reap_zombies() -> Vec<(u32, ReapedStatus)> {
    let mut reaped = Vec::new();
    loop {
        match waitpid(Pid::from_raw(-1), Some(WaitPidFlag::WNOHANG)) {
            Ok(WaitStatus::Exited(pid, code)) => {
                if let Ok(p) = u32::try_from(pid.as_raw()) {
                    reaped.push((p, ReapedStatus::Exited(code)));
                }
            }
            Ok(WaitStatus::Signaled(pid, sig, _)) => {
                if let Ok(p) = u32::try_from(pid.as_raw()) {
                    reaped.push((p, ReapedStatus::Signaled(128 + sig as i32)));
                }
            }
            Ok(WaitStatus::StillAlive) | Err(Errno::ECHILD) => break,
            Ok(_) => continue,
            Err(Errno::EINTR) => continue,
            Err(_) => break,
        }
    }
    reaped
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[test]
    fn clone_barrier_runs_hook_before_exec_and_reaps() {
        let hooked_pid = AtomicU32::new(0);
        let spec = SandboxSpec {
            sandbox_id: "test-clone".into(),
            name: "test-clone".into(),
            command: "/bin/true".into(),
            ..Default::default()
        };

        let pid = spawn_cloned_sandbox(&spec, |child_pid| {
            hooked_pid.store(child_pid, Ordering::Relaxed);
            Ok(())
        })
        .unwrap();

        assert!(pid > 0);
        assert_eq!(hooked_pid.load(Ordering::Relaxed), pid);

        // Give child brief time to exit and verify non-blocking reaper collects it.
        for _ in 0..50 {
            let reaped = reap_zombies();
            if let Some((_, ReapedStatus::Exited(code))) =
                reaped.into_iter().find(|(p, _)| *p == pid)
            {
                assert_eq!(code, 0);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("sandbox child {pid} was not reaped");
    }
}
