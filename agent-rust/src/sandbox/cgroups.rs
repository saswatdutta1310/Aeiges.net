use crate::error::AgentError;
use crate::proto::aegis::v1::CgroupLimits;
use std::fs;
use std::path::{Path, PathBuf};

pub fn sanitize_sandbox_id(sandbox_id: &str) -> Result<&str, AgentError> {
    if sandbox_id.is_empty()
        || sandbox_id == "."
        || sandbox_id == ".."
        || !sandbox_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
    {
        return Err(AgentError::SandboxSpawn {
            sandbox_id: sandbox_id.to_owned(),
            reason: "invalid sandbox_id characters".to_owned(),
        });
    }
    Ok(sandbox_id)
}

/// Creates `/sys/fs/cgroup/aegis/<sandbox_id>/` and writes `memory.max`, `memory.high`,
/// `cpu.max`, and `pids.max` BEFORE spawning the sandboxed child.
pub fn prepare_cgroup(
    root: &Path,
    sandbox_id: &str,
    limits: Option<&CgroupLimits>,
) -> Result<PathBuf, AgentError> {
    let clean_id = sanitize_sandbox_id(sandbox_id)?;
    fs::create_dir_all(root).map_err(|source| AgentError::Cgroup {
        path: root.display().to_string(),
        source,
    })?;

    // Best-effort enable controllers in parent/root subtree_control for cgroup v2 delegation.
    if let Some(parent) = root.parent() {
        let _ = fs::write(parent.join("cgroup.subtree_control"), "+cpu +memory +pids");
    }
    let _ = fs::write(root.join("cgroup.subtree_control"), "+cpu +memory +pids");

    let cg_dir = root.join(clean_id);
    fs::create_dir_all(&cg_dir).map_err(|source| AgentError::Cgroup {
        path: cg_dir.display().to_string(),
        source,
    })?;

    if let Some(lim) = limits {
        let mem_max = if lim.memory_max_bytes > 0 {
            lim.memory_max_bytes.to_string()
        } else {
            "max".to_owned()
        };
        write_cg_file(&cg_dir, "memory.max", &mem_max)?;

        let mem_high = if lim.memory_high_bytes > 0 {
            lim.memory_high_bytes.to_string()
        } else {
            "max".to_owned()
        };
        write_cg_file(&cg_dir, "memory.high", &mem_high)?;

        let period = if lim.cpu_period_us > 0 {
            lim.cpu_period_us
        } else {
            100_000
        };
        let cpu_max = if lim.cpu_quota_us > 0 {
            format!("{} {}", lim.cpu_quota_us, period)
        } else {
            format!("max {}", period)
        };
        write_cg_file(&cg_dir, "cpu.max", &cpu_max)?;

        let pids_max = if lim.pids_max > 0 {
            lim.pids_max.to_string()
        } else {
            "max".to_owned()
        };
        write_cg_file(&cg_dir, "pids.max", &pids_max)?;
    }

    Ok(cg_dir)
}

fn write_cg_file(dir: &Path, name: &str, value: &str) -> Result<(), AgentError> {
    let path = dir.join(name);
    fs::write(&path, value).map_err(|source| AgentError::Cgroup {
        path: path.display().to_string(),
        source,
    })
}

pub fn attach_pid(cg_dir: &Path, pid: u32) -> Result<(), AgentError> {
    write_cg_file(cg_dir, "cgroup.procs", &pid.to_string())
}

/// Reads `memory.current` (bytes) and `cpu.stat` (`usage_usec`) from cgroups v2.
pub fn read_accounting(cg_dir: &Path) -> (u64, u64) {
    let mem_current = fs::read_to_string(cg_dir.join("memory.current"))
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);

    let cpu_usec = fs::read_to_string(cg_dir.join("cpu.stat"))
        .ok()
        .and_then(|content| {
            for line in content.lines() {
                if let Some(rest) = line.strip_prefix("usage_usec ") {
                    return rest.trim().parse::<u64>().ok();
                }
            }
            None
        })
        .unwrap_or(0);

    (mem_current, cpu_usec)
}

pub fn remove_cgroup(cg_dir: &Path) {
    let _ = fs::write(cg_dir.join("cgroup.kill"), "1");
    for attempt in 0..10 {
        match fs::remove_dir(cg_dir) {
            Ok(()) => return,
            Err(_) if !cg_dir.exists() => return,
            Err(_) if attempt < 9 => std::thread::sleep(std::time::Duration::from_millis(5)),
            Err(_) => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn writes_cgroup_v2_limits_and_reads_accounting() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp_root = std::env::temp_dir().join(format!("aegis-cg-test-{nanos}"));
        let limits = CgroupLimits {
            memory_max_bytes: 64 * 1024 * 1024,
            memory_high_bytes: 48 * 1024 * 1024,
            cpu_quota_us: 25_000,
            cpu_period_us: 100_000,
            pids_max: 32,
        };
        let cg_dir = prepare_cgroup(&tmp_root, "sbx-1", Some(&limits)).unwrap();
        assert_eq!(
            fs::read_to_string(cg_dir.join("memory.max")).unwrap(),
            (64 * 1024 * 1024).to_string()
        );
        assert_eq!(
            fs::read_to_string(cg_dir.join("cpu.max")).unwrap(),
            "25000 100000"
        );
        assert_eq!(fs::read_to_string(cg_dir.join("pids.max")).unwrap(), "32");

        fs::write(cg_dir.join("memory.current"), "1048576\n").unwrap();
        fs::write(cg_dir.join("cpu.stat"), "usage_usec 4200\nuser_usec 3000\n").unwrap();
        assert_eq!(read_accounting(&cg_dir), (1_048_576, 4200));

        let _ = fs::remove_dir_all(&tmp_root);
    }
}
