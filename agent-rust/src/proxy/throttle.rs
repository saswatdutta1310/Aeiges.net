use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug)]
struct BucketState {
    tokens: f64,
    last_refill: Instant,
}

/// Async token-bucket rate limiter for proxy bandwidth throttling.
#[derive(Debug)]
pub struct TokenBucket {
    bytes_per_sec: f64,
    burst_bytes: f64,
    state: Mutex<BucketState>,
}

impl TokenBucket {
    pub fn new(bytes_per_sec: u64, burst_bytes: u64) -> Option<Self> {
        if bytes_per_sec == 0 {
            return None;
        }
        let burst = if burst_bytes > 0 {
            burst_bytes as f64
        } else {
            ((bytes_per_sec / 10).max(4096)) as f64
        };
        Some(Self {
            bytes_per_sec: bytes_per_sec as f64,
            burst_bytes: burst,
            state: Mutex::new(BucketState {
                tokens: burst,
                last_refill: Instant::now(),
            }),
        })
    }

    /// Consumes `bytes` from the bucket, sleeping asynchronously if tokens are exhausted.
    /// Returns the number of bytes that experienced throttling delay.
    pub async fn consume(&self, bytes: usize) -> u64 {
        if bytes == 0 {
            return 0;
        }
        let wait_duration = {
            let mut guard = self.state.lock().expect("token bucket mutex poisoned");
            let now = Instant::now();
            let elapsed = now.duration_since(guard.last_refill).as_secs_f64();
            if elapsed > 0.0 {
                guard.tokens = (guard.tokens + elapsed * self.bytes_per_sec).min(self.burst_bytes);
                guard.last_refill = now;
            }
            guard.tokens -= bytes as f64;
            if guard.tokens < 0.0 {
                Some(Duration::from_secs_f64(
                    (-guard.tokens) / self.bytes_per_sec,
                ))
            } else {
                None
            }
        };

        if let Some(dur) = wait_duration {
            tokio::time::sleep(dur).await;
            bytes as u64
        } else {
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn token_bucket_paces_bursts() {
        let bucket = TokenBucket::new(10_000, 1_000).expect("bucket enabled");
        assert_eq!(bucket.consume(1_000).await, 0);
        let start = Instant::now();
        let throttled = bucket.consume(1_000).await;
        assert_eq!(throttled, 1_000);
        assert!(start.elapsed() >= Duration::from_millis(75));
    }
}
