use crate::proto::aegis::v1::{ProcessMetrics, ProcessState};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::Read;

struct CachedPidMeta {
    starttime_ticks: u64,
    last_seen_gen: u64,
    last_cpu_ticks: u64,
    uid: u32,
    comm: String,
    cmdline: String,
    sandbox_id: String,
    cgroup_path: String,
}

pub struct PidCollector {
    cache: HashMap<u32, CachedPidMeta>,
    scan_gen: u64,
    clk_tck: u64,
    page_size: u64,
    path_buf: String,
    raw_buf: Vec<u8>,
}

impl PidCollector {
    pub fn new(clk_tck: u64, page_size: u64) -> Self {
        Self {
            cache: HashMap::with_capacity(512),
            scan_gen: 0,
            clk_tck: clk_tck.max(1),
            page_size,
            path_buf: String::with_capacity(64),
            raw_buf: Vec::with_capacity(4096),
        }
    }

    pub fn collect(
        &mut self,
        scratch: &mut String,
        elapsed_secs: f64,
        max_processes: usize,
    ) -> Vec<ProcessMetrics> {
        self.scan_gen = self.scan_gen.wrapping_add(1);
        let scan_gen = self.scan_gen;

        let Ok(entries) = fs::read_dir("/proc") else {
            return Vec::new();
        };

        let mut out = Vec::with_capacity(self.cache.len().max(128));

        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(pid_str) = file_name.to_str() else {
                continue;
            };
            if !pid_str.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(pid) = pid_str.parse::<u32>() else {
                continue;
            };

            if let Some(proc_metric) = self.read_pid(pid, scratch, elapsed_secs, scan_gen) {
                out.push(proc_metric);
            }
        }

        self.cache.retain(|_, meta| meta.last_seen_gen == scan_gen);

        if max_processes > 0 && out.len() > max_processes {
            out.select_nth_unstable_by(max_processes, |a, b| {
                b.cpu_percent
                    .total_cmp(&a.cpu_percent)
                    .then_with(|| b.rss_bytes.cmp(&a.rss_bytes))
            });
            out.truncate(max_processes);
        }
        out.shrink_to_fit();

        out
    }

    pub fn comm_for_pid(&self, pid: u32) -> Option<&str> {
        self.cache.get(&pid).map(|m| m.comm.as_str())
    }

    fn read_pid(
        &mut self,
        pid: u32,
        scratch: &mut String,
        elapsed_secs: f64,
        scan_gen: u64,
    ) -> Option<ProcessMetrics> {
        self.path_buf.clear();
        let _ = write!(self.path_buf, "/proc/{pid}/stat");
        scratch.clear();
        File::open(&self.path_buf)
            .ok()?
            .read_to_string(scratch)
            .ok()?;

        let open_paren = scratch.find('(')?;
        let close_paren = scratch.rfind(')')?;
        if close_paren <= open_paren || close_paren + 2 >= scratch.len() {
            return None;
        }
        let stat_comm = &scratch[open_paren + 1..close_paren];
        let after = &scratch[close_paren + 2..];

        let mut fields = after.split_ascii_whitespace();
        let state = match fields.next()?.as_bytes().first().copied() {
            Some(b'R') => ProcessState::Running,
            Some(b'S') => ProcessState::Sleeping,
            Some(b'D') => ProcessState::DiskSleep,
            Some(b'Z') => ProcessState::Zombie,
            Some(b'T') | Some(b't') => ProcessState::Stopped,
            Some(b'I') => ProcessState::Idle,
            _ => ProcessState::Unspecified,
        };
        let ppid = parse_u32(fields.next()); // idx 1
        let _pgrp = fields.next(); // idx 2
        let _session = fields.next(); // idx 3
        let _tty = fields.next(); // idx 4
        let _tpgid = fields.next(); // idx 5
        let _flags = fields.next(); // idx 6
        let minor_faults = parse_u64(fields.next()); // idx 7
        let _cminflt = fields.next(); // idx 8
        let major_faults = parse_u64(fields.next()); // idx 9
        let _cmajflt = fields.next(); // idx 10
        let utime_ticks = parse_u64(fields.next()); // idx 11
        let stime_ticks = parse_u64(fields.next()); // idx 12
        let _cutime = fields.next(); // idx 13
        let _cstime = fields.next(); // idx 14
        let _priority = fields.next(); // idx 15
        let _nice = fields.next(); // idx 16
        let num_threads = parse_u32(fields.next()); // idx 17
        let _itrealvalue = fields.next(); // idx 18
        let starttime_ticks = parse_u64(fields.next()); // idx 19
        let vms_bytes = parse_u64(fields.next()); // idx 20
        let rss_pages = parse_u64(fields.next()); // idx 21
        let rss_bytes = rss_pages.saturating_mul(self.page_size);

        let total_cpu_ticks = utime_ticks.saturating_add(stime_ticks);

        let needs_meta_refresh = match self.cache.get(&pid) {
            Some(meta) => meta.starttime_ticks != starttime_ticks,
            None => true,
        };

        if needs_meta_refresh {
            let comm = stat_comm.to_owned();
            let cmdline = read_cmdline(&mut self.path_buf, &mut self.raw_buf, pid);
            let uid = read_uid(&mut self.path_buf, scratch, pid);
            let (cgroup_path, sandbox_id) = read_cgroup(&mut self.path_buf, scratch, pid);

            self.cache.insert(
                pid,
                CachedPidMeta {
                    starttime_ticks,
                    last_seen_gen: scan_gen,
                    last_cpu_ticks: total_cpu_ticks,
                    uid,
                    comm,
                    cmdline,
                    sandbox_id,
                    cgroup_path,
                },
            );
        }

        let meta = self.cache.get_mut(&pid)?;
        meta.last_seen_gen = scan_gen;

        let cpu_percent = if !needs_meta_refresh && elapsed_secs > 0.0 {
            let delta_ticks = total_cpu_ticks.saturating_sub(meta.last_cpu_ticks);
            (delta_ticks as f64 / (elapsed_secs * self.clk_tck as f64)) * 100.0
        } else {
            0.0
        };
        meta.last_cpu_ticks = total_cpu_ticks;

        let (io_rchar, io_wchar, io_read_bytes, io_write_bytes) =
            read_pid_io(&mut self.path_buf, scratch, pid);

        Some(ProcessMetrics {
            pid,
            ppid,
            uid: meta.uid,
            comm: meta.comm.clone(),
            cmdline: meta.cmdline.clone(),
            state: state as i32,
            num_threads,
            utime_ticks,
            stime_ticks,
            cpu_percent,
            rss_bytes,
            vms_bytes,
            minor_faults,
            major_faults,
            io_read_bytes,
            io_write_bytes,
            io_rchar,
            io_wchar,
            sandbox_id: meta.sandbox_id.clone(),
            cgroup_path: meta.cgroup_path.clone(),
        })
    }
}

fn read_cmdline(path_buf: &mut String, raw_buf: &mut Vec<u8>, pid: u32) -> String {
    path_buf.clear();
    let _ = write!(path_buf, "/proc/{pid}/cmdline");
    raw_buf.clear();
    let Ok(mut file) = File::open(&*path_buf) else {
        return String::new();
    };
    if file.read_to_end(raw_buf).is_err() || raw_buf.is_empty() {
        return String::new();
    }
    // Truncate long command lines to keep telemetry frames compact.
    let cap = raw_buf.len().min(64);
    let mut out = String::with_capacity(cap);
    for &b in &raw_buf[..cap] {
        if b == 0 {
            if !out.ends_with(' ') {
                out.push(' ');
            }
        } else if b.is_ascii() && !b.is_ascii_control() {
            out.push(b as char);
        } else {
            out.push('?');
        }
    }
    out.trim_end().to_owned()
}

fn read_uid(path_buf: &mut String, scratch: &mut String, pid: u32) -> u32 {
    path_buf.clear();
    let _ = write!(path_buf, "/proc/{pid}/status");
    scratch.clear();
    let Ok(mut file) = File::open(&*path_buf) else {
        return 0;
    };
    if file.read_to_string(scratch).is_err() {
        return 0;
    }
    for line in scratch.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            return rest
                .split_ascii_whitespace()
                .next()
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(0);
        }
    }
    0
}

fn read_cgroup(path_buf: &mut String, scratch: &mut String, pid: u32) -> (String, String) {
    path_buf.clear();
    let _ = write!(path_buf, "/proc/{pid}/cgroup");
    scratch.clear();
    let Ok(mut file) = File::open(&*path_buf) else {
        return (String::new(), String::new());
    };
    if file.read_to_string(scratch).is_err() {
        return (String::new(), String::new());
    }
    for line in scratch.lines() {
        // cgroup v2 unified hierarchy starts with "0::"
        if let Some(cg_path) = line.strip_prefix("0::") {
            let sandbox_id = extract_sandbox_id(cg_path).unwrap_or_default();
            let stored_path = if !sandbox_id.is_empty() || cg_path.len() <= 48 {
                cg_path.to_owned()
            } else {
                String::new()
            };
            return (stored_path, sandbox_id);
        }
    }
    (String::new(), String::new())
}

fn extract_sandbox_id(cgroup_path: &str) -> Option<String> {
    if let Some(pos) = cgroup_path.find("/aegis/") {
        let rest = &cgroup_path[pos + "/aegis/".len()..];
        let id = rest.split('/').next().unwrap_or("");
        if !id.is_empty() {
            return Some(id.to_owned());
        }
    }
    None
}

fn read_pid_io(path_buf: &mut String, scratch: &mut String, pid: u32) -> (u64, u64, u64, u64) {
    path_buf.clear();
    let _ = write!(path_buf, "/proc/{pid}/io");
    scratch.clear();
    let Ok(mut file) = File::open(&*path_buf) else {
        return (0, 0, 0, 0);
    };
    if file.read_to_string(scratch).is_err() {
        return (0, 0, 0, 0);
    }
    let (mut rchar, mut wchar, mut read_bytes, mut write_bytes) = (0, 0, 0, 0);
    for line in scratch.lines() {
        if let Some((k, v)) = line.split_once(':') {
            let val = v.trim().parse::<u64>().unwrap_or(0);
            match k {
                "rchar" => rchar = val,
                "wchar" => wchar = val,
                "read_bytes" => read_bytes = val,
                "write_bytes" => write_bytes = val,
                _ => {}
            }
        }
    }
    (rchar, wchar, read_bytes, write_bytes)
}

#[inline]
fn parse_u32(val: Option<&str>) -> u32 {
    val.and_then(|s| s.parse::<u32>().ok()).unwrap_or(0)
}

#[inline]
fn parse_u64(val: Option<&str>) -> u64 {
    val.and_then(|s| s.parse::<u64>().ok()).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_self_pid_and_hits_cache() {
        let mut collector = PidCollector::new(100, 4096);
        let mut scratch = String::with_capacity(4096);
        let first = collector.collect(&mut scratch, 0.1, 0);
        let my_pid = std::process::id();
        assert!(first.iter().any(|p| p.pid == my_pid));
        let second = collector.collect(&mut scratch, 0.1, 0);
        assert!(second.iter().any(|p| p.pid == my_pid));
    }

    #[test]
    fn extracts_aegis_sandbox_id() {
        assert_eq!(
            extract_sandbox_id("/aegis/sbx-alpha/sub").as_deref(),
            Some("sbx-alpha")
        );
        assert_eq!(extract_sandbox_id("/user.slice/foo.service"), None);
    }
}
