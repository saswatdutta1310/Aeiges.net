pub mod cgroups;
pub mod namespace;

use crate::proto::aegis::v1::{
    SandboxDesiredState, SandboxLifecycleState, SandboxSignal, SandboxSignalType, SandboxSpec,
    SandboxStatus,
};
use crate::sandbox::cgroups::{attach_pid, prepare_cgroup, read_accounting, remove_cgroup};
use crate::sandbox::namespace::{reap_zombies, spawn_cloned_sandbox, ReapedStatus};
use nix::sys::signal::{kill, Signal};
use nix::unistd::Pid;
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::{info, warn};

struct ManagedSandbox {
    spec: SandboxSpec,
    pid: Option<u32>,
    state: SandboxLifecycleState,
    exit_code: i32,
    cgroup_path: Option<PathBuf>,
    started_at_ns: u64,
    error_message: String,
}

pub struct SandboxManager {
    cgroup_root: PathBuf,
    sandboxes: HashMap<String, ManagedSandbox>,
}

impl SandboxManager {
    pub fn new(cgroup_root: impl Into<PathBuf>) -> Self {
        Self {
            cgroup_root: cgroup_root.into(),
            sandboxes: HashMap::new(),
        }
    }

    pub fn reconcile(&mut self, desired: &[SandboxSpec]) -> Result<Vec<String>, String> {
        self.reap_and_update();

        let mut desired_map: HashMap<&str, &SandboxSpec> = HashMap::new();
        for spec in desired {
            desired_map.insert(spec.sandbox_id.as_str(), spec);
        }

        let removed: Vec<String> = self
            .sandboxes
            .keys()
            .filter(|id| !desired_map.contains_key(id.as_str()))
            .cloned()
            .collect();

        for id in removed {
            self.stop_and_remove(&id);
        }

        let mut errors = Vec::new();
        for (id, spec) in desired_map {
            let wants_running =
                spec.desired_state == SandboxDesiredState::SandboxDesiredRunning as i32;
            let needs_respawn = match self.sandboxes.get(id) {
                None => true,
                Some(existing) => existing.spec != *spec,
            };

            if needs_respawn {
                if self.sandboxes.contains_key(id) {
                    if wants_running {
                        self.stop_sandbox(id, Signal::SIGTERM);
                        self.reap_and_update();
                    } else {
                        self.stop_and_remove(id);
                    }
                }
                if wants_running {
                    if let Err(err) = self.spawn_sandbox((*spec).clone()) {
                        warn!(sandbox_id = %id, error = %err, "sandbox spawn failed");
                        errors.push(format!("{id}: {err}"));
                    }
                } else {
                    self.sandboxes.insert(
                        id.to_owned(),
                        ManagedSandbox {
                            spec: (*spec).clone(),
                            pid: None,
                            state: SandboxLifecycleState::SandboxLifecycleStopped,
                            exit_code: 0,
                            cgroup_path: None,
                            started_at_ns: 0,
                            error_message: String::new(),
                        },
                    );
                }
            } else if !wants_running {
                self.stop_sandbox(id, Signal::SIGTERM);
            }
        }

        if errors.is_empty() {
            Ok(self.active_sandbox_ids())
        } else {
            Err(errors.join("; "))
        }
    }

    pub fn handle_signal(&mut self, sig: &SandboxSignal) {
        self.reap_and_update();
        let signal_type = SandboxSignalType::try_from(sig.signal)
            .unwrap_or(SandboxSignalType::SandboxSignalUnspecified);
        match signal_type {
            SandboxSignalType::SandboxSignalStart => {
                if let Some(sbx) = self.sandboxes.get(&sig.sandbox_id) {
                    if sbx.state != SandboxLifecycleState::SandboxLifecycleRunning {
                        let spec = sbx.spec.clone();
                        let _ = self.spawn_sandbox(spec);
                    }
                }
            }
            SandboxSignalType::SandboxSignalStop => {
                self.stop_sandbox(&sig.sandbox_id, Signal::SIGTERM)
            }
            SandboxSignalType::SandboxSignalKill => {
                self.stop_sandbox(&sig.sandbox_id, Signal::SIGKILL)
            }
            SandboxSignalType::SandboxSignalRestart => {
                self.stop_sandbox(&sig.sandbox_id, Signal::SIGTERM);
                self.reap_and_update();
                if let Some(sbx) = self.sandboxes.get(&sig.sandbox_id) {
                    let spec = sbx.spec.clone();
                    let _ = self.spawn_sandbox(spec);
                }
            }
            SandboxSignalType::SandboxSignalUnspecified => {}
        }
    }

    fn spawn_sandbox(&mut self, spec: SandboxSpec) -> Result<(), String> {
        let id = spec.sandbox_id.clone();
        let cg_dir = prepare_cgroup(&self.cgroup_root, &id, spec.cgroup_limits.as_ref())
            .map_err(|e| e.to_string())?;

        let cg_for_hook = cg_dir.clone();
        let spawn_res = spawn_cloned_sandbox(&spec, |pid| attach_pid(&cg_for_hook, pid));

        match spawn_res {
            Ok(pid) => {
                info!(sandbox_id = %id, pid, cgroup = %cg_dir.display(), "spawned isolated sandbox");
                self.sandboxes.insert(
                    id,
                    ManagedSandbox {
                        spec,
                        pid: Some(pid),
                        state: SandboxLifecycleState::SandboxLifecycleRunning,
                        exit_code: 0,
                        cgroup_path: Some(cg_dir),
                        started_at_ns: now_ns(),
                        error_message: String::new(),
                    },
                );
                Ok(())
            }
            Err(err) => {
                remove_cgroup(&cg_dir);
                let msg = err.to_string();
                self.sandboxes.insert(
                    id,
                    ManagedSandbox {
                        spec,
                        pid: None,
                        state: SandboxLifecycleState::SandboxLifecycleFailed,
                        exit_code: -1,
                        cgroup_path: None,
                        started_at_ns: 0,
                        error_message: msg.clone(),
                    },
                );
                Err(msg)
            }
        }
    }

    fn stop_sandbox(&mut self, sandbox_id: &str, signal: Signal) {
        if let Some(sbx) = self.sandboxes.get_mut(sandbox_id) {
            if let Some(pid) = sbx.pid {
                if let Ok(raw_pid) = i32::try_from(pid) {
                    let _ = kill(Pid::from_raw(raw_pid), signal);
                }
            }
            if sbx.state == SandboxLifecycleState::SandboxLifecycleRunning {
                sbx.state = SandboxLifecycleState::SandboxLifecycleStopped;
            }
        }
    }

    fn stop_and_remove(&mut self, sandbox_id: &str) {
        if let Some(sbx) = self.sandboxes.get_mut(sandbox_id) {
            if let Some(pid) = sbx.pid.take() {
                if let Ok(raw_pid) = i32::try_from(pid) {
                    let p = Pid::from_raw(raw_pid);
                    let _ = kill(p, Signal::SIGKILL);
                    let _ = nix::sys::wait::waitpid(p, None);
                }
            }
        }
        self.reap_and_update();
        if let Some(sbx) = self.sandboxes.remove(sandbox_id) {
            if let Some(cg) = sbx.cgroup_path {
                remove_cgroup(&cg);
            }
        }
    }

    pub fn reap_and_update(&mut self) {
        if self.sandboxes.values().all(|s| s.pid.is_none()) {
            return;
        }
        for (pid, status) in reap_zombies() {
            for sbx in self.sandboxes.values_mut() {
                if sbx.pid == Some(pid) {
                    sbx.pid = None;
                    match status {
                        ReapedStatus::Exited(code) => {
                            sbx.exit_code = code;
                            sbx.state =
                                if sbx.state == SandboxLifecycleState::SandboxLifecycleStopped {
                                    SandboxLifecycleState::SandboxLifecycleStopped
                                } else {
                                    SandboxLifecycleState::SandboxLifecycleExited
                                };
                        }
                        ReapedStatus::Signaled(code) => {
                            sbx.exit_code = code;
                            sbx.state = SandboxLifecycleState::SandboxLifecycleStopped;
                        }
                    }
                    if let Some(cg) = sbx.cgroup_path.take() {
                        remove_cgroup(&cg);
                    }
                }
            }
        }
    }

    /// Reaps exited children and snapshots live cgroups v2 accounting at 100ms intervals.
    pub fn snapshot_statuses(&mut self) -> Vec<SandboxStatus> {
        self.reap_and_update();
        self.sandboxes
            .values()
            .map(|sbx| {
                let (mem_cur, cpu_usec) = sbx
                    .cgroup_path
                    .as_deref()
                    .map(read_accounting)
                    .unwrap_or((0, 0));
                let mem_limit = sbx
                    .spec
                    .cgroup_limits
                    .as_ref()
                    .map(|l| l.memory_max_bytes)
                    .unwrap_or(0);
                SandboxStatus {
                    sandbox_id: sbx.spec.sandbox_id.clone(),
                    name: sbx.spec.name.clone(),
                    pid: sbx.pid.unwrap_or(0),
                    state: sbx.state as i32,
                    exit_code: sbx.exit_code,
                    cgroup_path: sbx
                        .cgroup_path
                        .as_ref()
                        .map(|p| p.display().to_string())
                        .unwrap_or_default(),
                    memory_current_bytes: mem_cur,
                    memory_limit_bytes: mem_limit,
                    cpu_usage_usec: cpu_usec,
                    started_at_ns: sbx.started_at_ns,
                    error_message: sbx.error_message.clone(),
                }
            })
            .collect()
    }

    pub fn active_sandbox_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .sandboxes
            .iter()
            .filter(|(_, s)| s.state == SandboxLifecycleState::SandboxLifecycleRunning)
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        ids
    }

    pub fn shutdown(&mut self) {
        let ids: Vec<String> = self.sandboxes.keys().cloned().collect();
        for id in ids {
            self.stop_and_remove(&id);
        }
    }
}

fn now_ns() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}
