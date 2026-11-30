pub mod grpc_stream;
pub mod uds;

use crate::proto::aegis::v1::TelemetryFrame;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

pub type SharedTransportState = Arc<TransportState>;

/// Shared state between the 100ms collector thread and the async gRPC transport.
pub struct TransportState {
    ring: Mutex<TelemetryRing>,
    pub notify: Notify,
    pub dropped_frames: AtomicU64,
    pub interval_ms: AtomicU64,
    pub applied_generation: AtomicU64,
    applied_hash: Mutex<String>,
}

impl TransportState {
    pub fn new(ring_capacity: usize, initial_interval_ms: u64) -> SharedTransportState {
        Arc::new(Self {
            ring: Mutex::new(TelemetryRing::new(ring_capacity)),
            notify: Notify::new(),
            dropped_frames: AtomicU64::new(0),
            interval_ms: AtomicU64::new(initial_interval_ms.max(20)),
            applied_generation: AtomicU64::new(0),
            applied_hash: Mutex::new(String::new()),
        })
    }

    pub fn push_frame(&self, frame: TelemetryFrame) {
        let dropped = {
            let mut guard = self.ring.lock().expect("telemetry ring mutex poisoned");
            guard.push(frame)
        };
        if dropped {
            self.dropped_frames.fetch_add(1, Ordering::Relaxed);
        }
        self.notify.notify_one();
    }

    pub fn pop_frame(&self) -> Option<TelemetryFrame> {
        let mut guard = self.ring.lock().expect("telemetry ring mutex poisoned");
        guard.pop_front()
    }

    pub fn len(&self) -> usize {
        let guard = self.ring.lock().expect("telemetry ring mutex poisoned");
        guard.len()
    }

    pub fn applied_config_hash(&self) -> String {
        self.applied_hash
            .lock()
            .expect("config hash mutex poisoned")
            .clone()
    }

    pub fn set_applied_config_hash(&self, hash: &str) {
        let mut guard = self
            .applied_hash
            .lock()
            .expect("config hash mutex poisoned");
        guard.clear();
        guard.push_str(hash);
    }
}

/// Bounded FIFO ring buffer of TelemetryFrame batches. Drops the oldest frame on overflow.
pub struct TelemetryRing {
    buf: VecDeque<TelemetryFrame>,
    capacity: usize,
}

impl TelemetryRing {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            buf: VecDeque::with_capacity(cap),
            capacity: cap,
        }
    }

    /// Returns true if an old frame was evicted due to capacity saturation.
    pub fn push(&mut self, frame: TelemetryFrame) -> bool {
        let mut evicted = false;
        if self.buf.len() >= self.capacity {
            self.buf.pop_front();
            evicted = true;
        }
        self.buf.push_back(frame);
        evicted
    }

    pub fn pop_front(&mut self) -> Option<TelemetryFrame> {
        self.buf.pop_front()
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_drops_oldest_when_full() {
        let mut ring = TelemetryRing::new(64);
        for seq in 1..=70 {
            let evicted = ring.push(TelemetryFrame {
                seq,
                ..Default::default()
            });
            assert_eq!(evicted, seq > 64);
        }
        assert_eq!(ring.len(), 64);
        assert_eq!(ring.pop_front().unwrap().seq, 7);
    }
}
