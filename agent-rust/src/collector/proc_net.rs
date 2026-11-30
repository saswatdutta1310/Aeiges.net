use crate::collector::proc_pid::PidCollector;
use crate::proto::aegis::v1::{SocketEntry, SocketProtocol, TcpState};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::Read;
use std::net::{Ipv4Addr, Ipv6Addr};

pub struct NetCollector {
    inode_map: HashMap<u64, (u32, String)>,
    seen_inodes: HashSet<u64>,
    path_buf: String,
}

impl NetCollector {
    pub fn new() -> Self {
        Self {
            inode_map: HashMap::with_capacity(256),
            seen_inodes: HashSet::with_capacity(256),
            path_buf: String::with_capacity(64),
        }
    }

    pub fn collect(&mut self, scratch: &mut String, pids: &PidCollector) -> Vec<SocketEntry> {
        let mut sockets = Vec::with_capacity(128);
        self.seen_inodes.clear();

        parse_proc_net_table(
            "/proc/net/tcp",
            SocketProtocol::Tcp,
            false,
            scratch,
            &mut sockets,
        );
        parse_proc_net_table(
            "/proc/net/tcp6",
            SocketProtocol::Tcp6,
            true,
            scratch,
            &mut sockets,
        );

        let mut has_unresolved = false;
        for sock in &sockets {
            if sock.inode != 0 {
                self.seen_inodes.insert(sock.inode);
                if !self.inode_map.contains_key(&sock.inode) {
                    has_unresolved = true;
                }
            }
        }

        if has_unresolved {
            self.refresh_inode_map(pids);
        }
        self.inode_map
            .retain(|inode, _| self.seen_inodes.contains(inode));

        for sock in &mut sockets {
            if let Some((pid, comm)) = self.inode_map.get(&sock.inode) {
                sock.pid = *pid;
                sock.process_comm = comm.clone();
            }
        }
        sockets.shrink_to_fit();

        sockets
    }

    fn refresh_inode_map(&mut self, pids: &PidCollector) {
        let Ok(proc_entries) = fs::read_dir("/proc") else {
            return;
        };
        for entry in proc_entries.flatten() {
            let name = entry.file_name();
            let Some(pid_str) = name.to_str() else {
                continue;
            };
            if !pid_str.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(pid) = pid_str.parse::<u32>() else {
                continue;
            };

            self.path_buf.clear();
            let _ = write!(self.path_buf, "/proc/{pid}/fd");
            let Ok(fd_entries) = fs::read_dir(&self.path_buf) else {
                continue;
            };
            for fd in fd_entries.flatten() {
                let Ok(target) = fs::read_link(fd.path()) else {
                    continue;
                };
                let Some(target_str) = target.to_str() else {
                    continue;
                };
                if let Some(inode) = parse_socket_inode(target_str) {
                    if self.seen_inodes.contains(&inode) && !self.inode_map.contains_key(&inode) {
                        let comm = pids.comm_for_pid(pid).unwrap_or_default().to_owned();
                        self.inode_map.insert(inode, (pid, comm));
                    }
                }
            }
        }
    }
}

fn parse_socket_inode(link_target: &str) -> Option<u64> {
    let rest = link_target.strip_prefix("socket:[")?;
    let num = rest.strip_suffix(']')?;
    num.parse::<u64>().ok()
}

fn parse_proc_net_table(
    path: &str,
    protocol: SocketProtocol,
    is_v6: bool,
    scratch: &mut String,
    out: &mut Vec<SocketEntry>,
) {
    scratch.clear();
    let Ok(mut file) = File::open(path) else {
        return;
    };
    if file.read_to_string(scratch).is_err() {
        return;
    }

    for line in scratch.lines().skip(1) {
        let mut cols = line.split_ascii_whitespace();
        let _sl = cols.next();
        let Some(local_raw) = cols.next() else {
            continue;
        };
        let Some(remote_raw) = cols.next() else {
            continue;
        };
        let Some(state_raw) = cols.next() else {
            continue;
        };
        let Some(queues_raw) = cols.next() else {
            continue;
        };
        let _tr_tm = cols.next();
        let _retrnsmt = cols.next();
        let Some(uid_raw) = cols.next() else {
            continue;
        };
        let _timeout = cols.next();
        let Some(inode_raw) = cols.next() else {
            continue;
        };

        let (local_addr, local_port) = parse_addr_port(local_raw, is_v6);
        let (remote_addr, remote_port) = parse_addr_port(remote_raw, is_v6);
        let state = parse_tcp_state(state_raw);
        let (tx_queue_bytes, rx_queue_bytes) = parse_queues(queues_raw);
        let uid = uid_raw.parse::<u32>().unwrap_or(0);
        let inode = inode_raw.parse::<u64>().unwrap_or(0);

        out.push(SocketEntry {
            protocol: protocol as i32,
            local_addr,
            local_port,
            remote_addr,
            remote_port,
            state: state as i32,
            inode,
            uid,
            pid: 0,
            process_comm: String::new(),
            tx_queue_bytes,
            rx_queue_bytes,
        });
    }
}

fn parse_addr_port(raw: &str, is_v6: bool) -> (String, u32) {
    let Some((hex_ip, hex_port)) = raw.split_once(':') else {
        return (String::new(), 0);
    };
    let port = u32::from_str_radix(hex_port, 16).unwrap_or(0);
    let ip = if is_v6 {
        parse_ipv6_hex(hex_ip)
    } else {
        parse_ipv4_hex(hex_ip)
    };
    (ip, port)
}

fn parse_ipv4_hex(hex: &str) -> String {
    let Ok(val) = u32::from_str_radix(hex, 16) else {
        return String::new();
    };
    Ipv4Addr::from(val.to_ne_bytes()).to_string()
}

fn parse_ipv6_hex(hex: &str) -> String {
    if hex.len() != 32 {
        return String::new();
    }
    let mut octets = [0u8; 16];
    for (i, chunk) in hex.as_bytes().as_chunks::<8>().0.iter().enumerate() {
        let Ok(chunk_str) = std::str::from_utf8(chunk) else {
            return String::new();
        };
        let Ok(word) = u32::from_str_radix(chunk_str, 16) else {
            return String::new();
        };
        octets[i * 4..(i + 1) * 4].copy_from_slice(&word.to_ne_bytes());
    }
    Ipv6Addr::from(octets).to_string()
}

fn parse_queues(raw: &str) -> (u64, u64) {
    let Some((tx, rx)) = raw.split_once(':') else {
        return (0, 0);
    };
    let tx_bytes = u64::from_str_radix(tx, 16).unwrap_or(0);
    let rx_bytes = u64::from_str_radix(rx, 16).unwrap_or(0);
    (tx_bytes, rx_bytes)
}

fn parse_tcp_state(hex: &str) -> TcpState {
    match u8::from_str_radix(hex, 16).unwrap_or(0) {
        0x01 => TcpState::Established,
        0x02 => TcpState::SynSent,
        0x03 => TcpState::SynRecv,
        0x04 => TcpState::FinWait1,
        0x05 => TcpState::FinWait2,
        0x06 => TcpState::TimeWait,
        0x07 => TcpState::Close,
        0x08 => TcpState::CloseWait,
        0x09 => TcpState::LastAck,
        0x0A => TcpState::Listen,
        0x0B => TcpState::Closing,
        _ => TcpState::Unspecified,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_loopback_ipv4_hex() {
        // Little-endian x86_64 representation of 127.0.0.1 is 0100007F
        if cfg!(target_endian = "little") {
            assert_eq!(parse_ipv4_hex("0100007F"), "127.0.0.1");
        }
        assert_eq!(parse_tcp_state("0A"), TcpState::Listen);
        assert_eq!(parse_socket_inode("socket:[12345]"), Some(12345));
    }
}
