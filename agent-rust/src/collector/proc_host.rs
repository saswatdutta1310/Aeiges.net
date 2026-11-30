use crate::proto::aegis::v1::{CpuJiffies, HostMetrics, PressureMetrics};
use std::fs::File;
use std::io::{self, Read};

pub struct HostCollector {
    prev_total: Option<CpuJiffies>,
    num_cpus: u32,
}

impl HostCollector {
    pub fn new(num_cpus: u32) -> Self {
        Self {
            prev_total: None,
            num_cpus,
        }
    }

    pub fn collect(&mut self, scratch: &mut String) -> HostMetrics {
        let mut metrics = HostMetrics {
            num_cpus: self.num_cpus,
            ..Default::default()
        };

        if read_into("/proc/stat", scratch).is_ok() {
            parse_proc_stat(scratch, &mut metrics);
        }

        if let Some(ref cur_total) = metrics.cpu_total {
            if let Some(ref prev) = self.prev_total {
                metrics.cpu_usage_percent = compute_cpu_percent(prev, cur_total);
            }
            self.prev_total = Some(cur_total.clone());
        }

        if read_into("/proc/meminfo", scratch).is_ok() {
            parse_meminfo(scratch, &mut metrics);
        }

        if read_into("/proc/loadavg", scratch).is_ok() {
            parse_loadavg(scratch, &mut metrics);
        }

        if read_into("/proc/uptime", scratch).is_ok() {
            if let Some(first) = scratch.split_ascii_whitespace().next() {
                if let Ok(secs) = first.parse::<f64>() {
                    metrics.uptime_secs = secs as u64;
                }
            }
        }

        metrics.psi_cpu = read_psi("/proc/pressure/cpu", scratch);
        metrics.psi_memory = read_psi("/proc/pressure/memory", scratch);
        metrics.psi_io = read_psi("/proc/pressure/io", scratch);

        metrics
    }
}

fn read_into(path: &str, scratch: &mut String) -> io::Result<()> {
    scratch.clear();
    let mut file = File::open(path)?;
    file.read_to_string(scratch)?;
    Ok(())
}

fn parse_proc_stat(content: &str, out: &mut HostMetrics) {
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("cpu") {
            let mut parts = rest.split_ascii_whitespace();
            if rest.starts_with(' ') {
                out.cpu_total = Some(parse_cpu_fields(u32::MAX, parts));
            } else if let Some(id_str) = parts.next() {
                if let Ok(core_id) = id_str.parse::<u32>() {
                    out.cpu_cores.push(parse_cpu_fields(core_id, parts));
                }
            }
        } else if let Some(rest) = line.strip_prefix("intr ") {
            if let Some(total) = rest.split_ascii_whitespace().next() {
                out.interrupts = total.parse::<u64>().unwrap_or(0);
            }
        } else if let Some(rest) = line.strip_prefix("ctxt ") {
            out.context_switches = rest.trim().parse::<u64>().unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("procs_running ") {
            out.procs_running = rest.trim().parse::<u64>().unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("procs_blocked ") {
            out.procs_blocked = rest.trim().parse::<u64>().unwrap_or(0);
        }
    }
}

fn parse_cpu_fields<'a>(core_id: u32, mut parts: impl Iterator<Item = &'a str>) -> CpuJiffies {
    let mut next_u64 = || {
        parts
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0)
    };
    CpuJiffies {
        core_id,
        user: next_u64(),
        nice: next_u64(),
        system: next_u64(),
        idle: next_u64(),
        iowait: next_u64(),
        irq: next_u64(),
        softirq: next_u64(),
        steal: next_u64(),
    }
}

fn compute_cpu_percent(prev: &CpuJiffies, cur: &CpuJiffies) -> f64 {
    let prev_idle = prev.idle.saturating_add(prev.iowait);
    let cur_idle = cur.idle.saturating_add(cur.iowait);

    let prev_total = prev.user
        + prev.nice
        + prev.system
        + prev.idle
        + prev.iowait
        + prev.irq
        + prev.softirq
        + prev.steal;
    let cur_total = cur.user
        + cur.nice
        + cur.system
        + cur.idle
        + cur.iowait
        + cur.irq
        + cur.softirq
        + cur.steal;

    let total_delta = cur_total.saturating_sub(prev_total);
    let idle_delta = cur_idle.saturating_sub(prev_idle);
    if total_delta == 0 {
        return 0.0;
    }
    let active = total_delta.saturating_sub(idle_delta) as f64;
    ((active / total_delta as f64) * 100.0).clamp(0.0, 100.0)
}

fn parse_meminfo(content: &str, out: &mut HostMetrics) {
    for line in content.lines() {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        let val_kb = rest
            .split_ascii_whitespace()
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let bytes = val_kb.saturating_mul(1024);
        match key {
            "MemTotal" => out.mem_total_bytes = bytes,
            "MemFree" => out.mem_free_bytes = bytes,
            "MemAvailable" => out.mem_available_bytes = bytes,
            "Buffers" => out.mem_buffers_bytes = bytes,
            "Cached" => out.mem_cached_bytes = bytes,
            "SwapTotal" => out.swap_total_bytes = bytes,
            "SwapFree" => out.swap_free_bytes = bytes,
            _ => {}
        }
    }
}

fn parse_loadavg(content: &str, out: &mut HostMetrics) {
    let mut parts = content.split_ascii_whitespace();
    out.load_avg_1m = parts
        .next()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    out.load_avg_5m = parts
        .next()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    out.load_avg_15m = parts
        .next()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
}

fn read_psi(path: &str, scratch: &mut String) -> Option<PressureMetrics> {
    if read_into(path, scratch).is_err() {
        return None;
    }
    let mut psi = PressureMetrics::default();
    let mut any = false;
    for line in scratch.lines() {
        let mut parts = line.split_ascii_whitespace();
        let kind = parts.next()?;
        for kv in parts {
            if let Some((k, v)) = kv.split_once('=') {
                let val = v.parse::<f64>().unwrap_or(0.0);
                match (kind, k) {
                    ("some", "avg10") => {
                        psi.some_avg10 = val;
                        any = true;
                    }
                    ("some", "avg60") => psi.some_avg60 = val,
                    ("full", "avg10") => {
                        psi.full_avg10 = val;
                        any = true;
                    }
                    ("full", "avg60") => psi.full_avg60 = val,
                    _ => {}
                }
            }
        }
    }
    if any {
        Some(psi)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stat_and_cpu_delta() {
        let mut prev_m = HostMetrics::default();
        parse_proc_stat(
            "cpu  100 10 50 800 40 0 0 0 0 0\ncpu0 50 5 25 400 20 0 0 0 0 0\nctxt 4242\n",
            &mut prev_m,
        );
        let mut cur_m = HostMetrics::default();
        parse_proc_stat(
            "cpu  150 10 60 840 40 0 0 0 0 0\ncpu0 75 5 30 420 20 0 0 0 0 0\nctxt 4300\n",
            &mut cur_m,
        );

        let pct = compute_cpu_percent(
            prev_m.cpu_total.as_ref().unwrap(),
            cur_m.cpu_total.as_ref().unwrap(),
        );
        // Active delta = 60, total delta = 100 => 60.0%
        assert!((pct - 60.0).abs() < 0.01);
        assert_eq!(cur_m.cpu_cores.len(), 1);
        assert_eq!(cur_m.context_switches, 4300);
    }
}
