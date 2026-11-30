package broker

import (
	"sync"
	"sync/atomic"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
)

// DefaultSubscriberBuffer is the bounded per-subscriber channel capacity (64 frames).
const DefaultSubscriberBuffer = 64

// Subscriber receives non-blocking TelemetryFrame broadcasts.
type Subscriber struct {
	id         uint64
	nodeFilter string
	ch         chan *aegisv1.TelemetryFrame
	dropped    atomic.Uint64
	closeOnce  sync.Once
}

// C returns the read-only frame channel for this subscriber.
func (s *Subscriber) C() <-chan *aegisv1.TelemetryFrame {
	return s.ch
}

// Dropped returns the number of frames dropped for this slow subscriber.
func (s *Subscriber) Dropped() uint64 {
	return s.dropped.Load()
}

// Broker maintains lock-free atomic.Pointer snapshots per node and fans out
// telemetry frames to subscribers without ever blocking gRPC ingestion.
type Broker struct {
	mu          sync.RWMutex
	snapshots   map[string]*atomic.Pointer[aegisv1.TelemetryFrame]
	subscribers map[uint64]*Subscriber

	nextSubID      atomic.Uint64
	totalPublished atomic.Uint64
	totalDropped   atomic.Uint64
}

// NewBroker constructs a ready-to-use non-blocking telemetry broker.
func NewBroker() *Broker {
	return &Broker{
		snapshots:   make(map[string]*atomic.Pointer[aegisv1.TelemetryFrame]),
		subscribers: make(map[uint64]*Subscriber),
	}
}

// Publish atomically updates the hot-path snapshot for frame.NodeId and performs
// a non-blocking fan-out to matching subscribers.
func (b *Broker) Publish(frame *aegisv1.TelemetryFrame) {
	if frame == nil || frame.NodeId == "" {
		return
	}

	ptr := b.snapshotPtr(frame.NodeId)
	ptr.Store(frame)

	b.mu.RLock()
	for _, sub := range b.subscribers {
		if sub.nodeFilter != "" && sub.nodeFilter != frame.NodeId {
			continue
		}
		select {
		case sub.ch <- frame:
		default:
			sub.dropped.Add(1)
			b.totalDropped.Add(1)
		}
	}
	b.mu.RUnlock()

	b.totalPublished.Add(1)
}

func (b *Broker) snapshotPtr(nodeID string) *atomic.Pointer[aegisv1.TelemetryFrame] {
	b.mu.RLock()
	ptr, ok := b.snapshots[nodeID]
	b.mu.RUnlock()
	if ok {
		return ptr
	}

	b.mu.Lock()
	defer b.mu.Unlock()
	if ptr, ok = b.snapshots[nodeID]; ok {
		return ptr
	}
	ptr = &atomic.Pointer[aegisv1.TelemetryFrame]{}
	b.snapshots[nodeID] = ptr
	return ptr
}

// LatestSnapshot returns the latest TelemetryFrame for nodeID from the hot-path
// atomic.Pointer store, or nil if no frame has been observed.
func (b *Broker) LatestSnapshot(nodeID string) *aegisv1.TelemetryFrame {
	b.mu.RLock()
	ptr, ok := b.snapshots[nodeID]
	b.mu.RUnlock()
	if !ok {
		return nil
	}
	return ptr.Load()
}

// AllSnapshots returns the latest TelemetryFrame for every known node.
func (b *Broker) AllSnapshots() []*aegisv1.TelemetryFrame {
	b.mu.RLock()
	ptrs := make([]*atomic.Pointer[aegisv1.TelemetryFrame], 0, len(b.snapshots))
	for _, ptr := range b.snapshots {
		ptrs = append(ptrs, ptr)
	}
	b.mu.RUnlock()

	out := make([]*aegisv1.TelemetryFrame, 0, len(ptrs))
	for _, ptr := range ptrs {
		if frame := ptr.Load(); frame != nil {
			out = append(out, frame)
		}
	}
	return out
}

// Subscribe registers a bounded (cap=64) subscriber channel.
// If nodeFilter is empty, frames from all nodes are delivered.
func (b *Broker) Subscribe(nodeFilter string) (*Subscriber, func()) {
	sub := &Subscriber{
		id:         b.nextSubID.Add(1),
		nodeFilter: nodeFilter,
		ch:         make(chan *aegisv1.TelemetryFrame, DefaultSubscriberBuffer),
	}

	b.mu.Lock()
	b.subscribers[sub.id] = sub
	b.mu.Unlock()

	unsubscribe := func() {
		sub.closeOnce.Do(func() {
			b.mu.Lock()
			delete(b.subscribers, sub.id)
			b.mu.Unlock()
			close(sub.ch)
		})
	}
	return sub, unsubscribe
}

// TotalPublished returns the total number of frames published.
func (b *Broker) TotalPublished() uint64 {
	return b.totalPublished.Load()
}

// TotalDropped returns the cumulative number of frames dropped due to slow subscribers.
func (b *Broker) TotalDropped() uint64 {
	return b.totalDropped.Load()
}

// SubscriberCount returns the number of active subscribers.
func (b *Broker) SubscriberCount() int {
	b.mu.RLock()
	n := len(b.subscribers)
	b.mu.RUnlock()
	return n
}
