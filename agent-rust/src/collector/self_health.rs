use std::fs::File;
use std::io::Read;

/// Reads current process Resident Set Size (RSS) in bytes from `/proc/self/statm`
/// using a fixed stack buffer with zero heap allocation.
pub fn read_self_rss_bytes(page_size: u64) -> u64 {
    let mut buf = [0u8; 128];
    let Ok(mut file) = File::open("/proc/self/statm") else {
        return 0;
    };
    let Ok(n) = file.read(&mut buf) else {
        return 0;
    };
    let Ok(text) = std::str::from_utf8(&buf[..n]) else {
        return 0;
    };
    // /proc/self/statm format: <size> <resident> <shared> <text> <lib> <data> <dt>
    let mut parts = text.split_ascii_whitespace();
    let _size = parts.next();
    let resident_pages = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    resident_pages.saturating_mul(page_size)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_rss_is_non_zero() {
        let rss = read_self_rss_bytes(4096);
        assert!(rss > 0, "expected positive RSS from /proc/self/statm");
    }
}
