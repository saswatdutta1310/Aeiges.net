package reconciler

import (
	"sync"
	"sync/atomic"
	"time"
)

// ChaosKey uniquely identifies an active chaos timer on a node route.
type ChaosKey struct {
	NodeID  string
	RouteID string
}

// ChaosTTLInfo describes an active auto-reverting chaos rule timer.
type ChaosTTLInfo struct {
	NodeID      string `json:"node_id"`
	RouteID     string `json:"route_id"`
	ExpiresAtNs uint64 `json:"expires_at_ns"`
	RemainingMs int64  `json:"remaining_ms"`
}

type chaosEntry struct {
	token       uint64
	expiresAt   time.Time
	expiresAtNs uint64
	timer       *time.Timer
}

// ChaosTTLManager tracks auto-reverting chaos rule timers per (nodeID, routeID).
type ChaosTTLManager struct {
	mu      sync.Mutex
	entries map[ChaosKey]*chaosEntry
	nextTok atomic.Uint64
	stopped atomic.Bool
}

// NewChaosTTLManager creates a ChaosTTLManager.
func NewChaosTTLManager() *ChaosTTLManager {
	return &ChaosTTLManager{
		entries: make(map[ChaosKey]*chaosEntry),
	}
}

// Schedule sets or replaces an auto-revert timer for (nodeID, routeID).
// Returns the expiration timestamp in Unix nanoseconds.
func (m *ChaosTTLManager) Schedule(nodeID, routeID string, ttl time.Duration, onExpire func(nodeID, routeID string)) uint64 {
	if ttl <= 0 || m.stopped.Load() {
		return 0
	}
	return m.ScheduleAt(nodeID, routeID, time.Now().Add(ttl), onExpire)
}

// ScheduleAt sets or replaces an auto-revert timer for (nodeID, routeID) expiring at expiresAt.
// Returns the expiration timestamp in Unix nanoseconds.
func (m *ChaosTTLManager) ScheduleAt(nodeID, routeID string, expiresAt time.Time, onExpire func(nodeID, routeID string)) uint64 {
	ttl := time.Until(expiresAt)
	if ttl <= 0 || m.stopped.Load() {
		return 0
	}

	key := ChaosKey{NodeID: nodeID, RouteID: routeID}
	tok := m.nextTok.Add(1)
	expiresAtNs := uint64(expiresAt.UnixNano())

	m.mu.Lock()
	if m.stopped.Load() {
		m.mu.Unlock()
		return 0
	}
	if prev, ok := m.entries[key]; ok {
		prev.timer.Stop()
	}

	timer := time.AfterFunc(ttl, func() {
		m.mu.Lock()
		cur, ok := m.entries[key]
		if !ok || cur.token != tok || m.stopped.Load() {
			m.mu.Unlock()
			return
		}
		delete(m.entries, key)
		m.mu.Unlock()

		if onExpire != nil {
			onExpire(nodeID, routeID)
		}
	})

	m.entries[key] = &chaosEntry{
		token:       tok,
		expiresAt:   expiresAt,
		expiresAtNs: expiresAtNs,
		timer:       timer,
	}
	m.mu.Unlock()

	return expiresAtNs
}

// Cancel stops and removes any pending chaos TTL timer for (nodeID, routeID).
func (m *ChaosTTLManager) Cancel(nodeID, routeID string) {
	key := ChaosKey{NodeID: nodeID, RouteID: routeID}
	m.mu.Lock()
	if cur, ok := m.entries[key]; ok {
		cur.timer.Stop()
		delete(m.entries, key)
	}
	m.mu.Unlock()
}

// CancelNode stops and removes all pending chaos TTL timers for nodeID.
func (m *ChaosTTLManager) CancelNode(nodeID string) {
	m.mu.Lock()
	for k, cur := range m.entries {
		if k.NodeID == nodeID {
			cur.timer.Stop()
			delete(m.entries, k)
		}
	}
	m.mu.Unlock()
}

// Active returns snapshots of all currently scheduled chaos TTL timers.
func (m *ChaosTTLManager) Active() []ChaosTTLInfo {
	now := time.Now()
	m.mu.Lock()
	out := make([]ChaosTTLInfo, 0, len(m.entries))
	for k, cur := range m.entries {
		rem := cur.expiresAt.Sub(now).Milliseconds()
		if rem < 0 {
			rem = 0
		}
		out = append(out, ChaosTTLInfo{
			NodeID:      k.NodeID,
			RouteID:     k.RouteID,
			ExpiresAtNs: cur.expiresAtNs,
			RemainingMs: rem,
		})
	}
	m.mu.Unlock()
	return out
}

// Count returns the number of active chaos TTL timers.
func (m *ChaosTTLManager) Count() int {
	m.mu.Lock()
	n := len(m.entries)
	m.mu.Unlock()
	return n
}

// Stop cancels all active chaos timers and prevents new ones from scheduling.
func (m *ChaosTTLManager) Stop() {
	if !m.stopped.CompareAndSwap(false, true) {
		return
	}
	m.mu.Lock()
	for k, cur := range m.entries {
		cur.timer.Stop()
		delete(m.entries, k)
	}
	m.mu.Unlock()
}
