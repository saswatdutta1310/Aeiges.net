package reconciler

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"google.golang.org/protobuf/proto"
)

const (
	defaultTelemetryIntervalMs = 100
	agentCmdBufferSize         = 32
)

var (
	ErrNodeNotConnected = errors.New("reconciler: agent node is not connected")
	ErrInvalidArgument  = errors.New("reconciler: invalid argument")
	ErrRouteNotFound    = errors.New("reconciler: route not found")
)

// StateStore abstracts persistence for DesiredState snapshots.
type StateStore interface {
	SaveDesiredState(state *aegisv1.DesiredState) error
	ListDesiredStates() ([]*aegisv1.DesiredState, error)
}

type agentSession struct {
	id        uint64
	cmdCh     chan *aegisv1.HubControlCommand
	closeOnce sync.Once
}

func (s *agentSession) close() {
	s.closeOnce.Do(func() {
		close(s.cmdCh)
	})
}

type nodeEntry struct {
	desired *aegisv1.DesiredState
	summary *aegisv1.NodeSummary
	session *agentSession
}

// Engine manages per-node desired state, canonical SHA-256 config hashing,
// generation fencing, AgentHello drift detection, and auto-reverting chaos TTLs.
type Engine struct {
	mu            sync.RWMutex
	nodes         map[string]*nodeEntry
	store         StateStore
	ttlMgr        *ChaosTTLManager
	logger        *slog.Logger
	nextSessionID atomic.Uint64
	nextCmdID     atomic.Uint64
}

// NewEngine creates a reconciler Engine and hydrates persisted DesiredStates from store.
func NewEngine(st StateStore, logger *slog.Logger) (*Engine, error) {
	if logger == nil {
		logger = slog.Default()
	}
	eng := &Engine{
		nodes:  make(map[string]*nodeEntry),
		store:  st,
		ttlMgr: NewChaosTTLManager(),
		logger: logger,
	}

	if st != nil {
		states, err := st.ListDesiredStates()
		if err != nil {
			return nil, fmt.Errorf("load desired states: %w", err)
		}
		for _, ds := range states {
			if ds == nil || ds.NodeId == "" {
				continue
			}
			cloned := proto.Clone(ds).(*aegisv1.DesiredState)
			now := time.Now()
			expiredAny := false
			var reschedule []struct {
				routeID   string
				expiresAt time.Time
			}
			for _, r := range cloned.ProxyRoutes {
				if r != nil && r.Chaos != nil && r.Chaos.Enabled && r.Chaos.ExpiresAtUnixMs > 0 {
					expiresAt := time.UnixMilli(int64(r.Chaos.ExpiresAtUnixMs))
					if !expiresAt.After(now) {
						r.Chaos = &aegisv1.ChaosPolicy{Enabled: false}
						expiredAny = true
					} else {
						reschedule = append(reschedule, struct {
							routeID   string
							expiresAt time.Time
						}{routeID: r.RouteId, expiresAt: expiresAt})
					}
				}
			}

			oldHash := cloned.ConfigHash
			newHash, err := CanonicalizeAndHash(cloned)
			if err != nil {
				return nil, fmt.Errorf("canonicalize loaded state for %s: %w", ds.NodeId, err)
			}
			if expiredAny && newHash != oldHash {
				cloned.Generation++
				if err := st.SaveDesiredState(cloned); err != nil {
					return nil, fmt.Errorf("persist expired chaos state for %s: %w", ds.NodeId, err)
				}
			}

			eng.nodes[ds.NodeId] = &nodeEntry{
				desired: cloned,
				summary: &aegisv1.NodeSummary{
					NodeId:            ds.NodeId,
					DesiredGeneration: cloned.Generation,
				},
			}
			for _, item := range reschedule {
				eng.ttlMgr.ScheduleAt(ds.NodeId, item.routeID, item.expiresAt, eng.expireChaos)
			}
		}
	}
	return eng, nil
}

// Stop cancels all active chaos TTL timers.
func (e *Engine) Stop() {
	e.ttlMgr.Stop()
}

// CanonicalizeAndHash sorts proxy_routes and sandboxes deterministically, computes
// the canonical SHA-256 config_hash (excluding generation and config_hash itself),
// mutates state in place, and returns the hex hash.
func CanonicalizeAndHash(state *aegisv1.DesiredState) (string, error) {
	if state == nil {
		return "", fmt.Errorf("%w: nil desired state", ErrInvalidArgument)
	}

	slices.SortFunc(state.ProxyRoutes, func(a, b *aegisv1.ProxyRouteConfig) int {
		return cmp.Compare(a.GetRouteId(), b.GetRouteId())
	})
	for _, r := range state.ProxyRoutes {
		if r != nil && r.Chaos != nil && r.Chaos.HttpFault != nil && len(r.Chaos.HttpFault.MatchMethods) > 1 {
			slices.Sort(r.Chaos.HttpFault.MatchMethods)
		}
	}
	slices.SortFunc(state.Sandboxes, func(a, b *aegisv1.SandboxSpec) int {
		return cmp.Compare(a.GetSandboxId(), b.GetSandboxId())
	})

	canonical := proto.Clone(state).(*aegisv1.DesiredState)
	canonical.Generation = 0
	canonical.ConfigHash = ""

	raw, err := (proto.MarshalOptions{Deterministic: true}).Marshal(canonical)
	if err != nil {
		return "", fmt.Errorf("deterministic marshal desired state: %w", err)
	}
	sum := sha256.Sum256(raw)
	hash := hex.EncodeToString(sum[:])
	state.ConfigHash = hash
	return hash, nil
}

func (e *Engine) getOrCreateEntryLocked(nodeID string) (*nodeEntry, error) {
	if entry, ok := e.nodes[nodeID]; ok {
		return entry, nil
	}
	ds := &aegisv1.DesiredState{
		NodeId:              nodeID,
		Generation:          0,
		TelemetryIntervalMs: defaultTelemetryIntervalMs,
	}
	if _, err := CanonicalizeAndHash(ds); err != nil {
		return nil, err
	}
	entry := &nodeEntry{
		desired: ds,
		summary: &aegisv1.NodeSummary{
			NodeId:            nodeID,
			DesiredGeneration: ds.Generation,
		},
	}
	e.nodes[nodeID] = entry
	return entry, nil
}

// RegisterAgent attaches an agent control stream, performs drift detection on
// AgentHello, and immediately queues ApplyState if applied_config_hash differs.
func (e *Engine) RegisterAgent(nodeID, hostname string, hello *aegisv1.AgentHello) (<-chan *aegisv1.HubControlCommand, func(), error) {
	if nodeID == "" {
		return nil, nil, fmt.Errorf("%w: empty node_id", ErrInvalidArgument)
	}

	e.mu.Lock()
	entry, err := e.getOrCreateEntryLocked(nodeID)
	if err != nil {
		e.mu.Unlock()
		return nil, nil, err
	}

	if entry.session != nil {
		entry.session.close()
	}

	sess := &agentSession{
		id:    e.nextSessionID.Add(1),
		cmdCh: make(chan *aegisv1.HubControlCommand, agentCmdBufferSize),
	}
	entry.session = sess

	nowNs := uint64(time.Now().UnixNano())
	entry.summary.Connected = true
	entry.summary.LastSeenNs = nowNs
	if hostname != "" {
		entry.summary.Hostname = hostname
	}
	if hello != nil {
		if hello.KernelVersion != "" {
			entry.summary.KernelVersion = hello.KernelVersion
		}
		entry.summary.AppliedGeneration = hello.AppliedGeneration
	}
	entry.summary.DesiredGeneration = entry.desired.Generation

	// Drift detection: push full desired state immediately when applied_config_hash differs.
	appliedHash := ""
	if hello != nil {
		appliedHash = hello.AppliedConfigHash
	}
	if appliedHash != entry.desired.ConfigHash {
		e.enqueueApplyStateLocked(entry)
	}
	e.mu.Unlock()

	unregister := func() {
		e.mu.Lock()
		if cur, ok := e.nodes[nodeID]; ok && cur.session == sess {
			cur.summary.Connected = false
			cur.session = nil
		}
		e.mu.Unlock()
		sess.close()
	}
	return sess.cmdCh, unregister, nil
}

// HandleHeartbeat updates liveness/applied metadata and triggers re-sync on drift.
func (e *Engine) HandleHeartbeat(nodeID, hostname string, hb *aegisv1.AgentHeartbeat) {
	if nodeID == "" || hb == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	entry, ok := e.nodes[nodeID]
	if !ok {
		return
	}
	entry.summary.LastSeenNs = uint64(time.Now().UnixNano())
	if hostname != "" {
		entry.summary.Hostname = hostname
	}
	entry.summary.AppliedGeneration = hb.AppliedGeneration
	entry.summary.AgentRssBytes = hb.AgentRssBytes

	if hb.AppliedConfigHash != entry.desired.ConfigHash {
		e.enqueueApplyStateLocked(entry)
	}
}

// HandleReconcileResult updates applied generation and active resource counts from agent feedback.
func (e *Engine) HandleReconcileResult(nodeID string, res *aegisv1.ReconcileResult) {
	if nodeID == "" || res == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	entry, ok := e.nodes[nodeID]
	if !ok {
		return
	}
	entry.summary.LastSeenNs = uint64(time.Now().UnixNano())
	if res.Success {
		entry.summary.AppliedGeneration = res.Generation
		entry.summary.ActiveRoutes = uint32(len(res.ActiveRouteIds))
		entry.summary.ActiveSandboxes = uint32(len(res.ActiveSandboxIds))
	} else {
		e.logger.Warn("agent reconcile failed",
			"node_id", nodeID,
			"generation", res.Generation,
			"err", res.ErrorMessage,
		)
	}
}

// UpdateFromTelemetry refreshes node summary counters from incoming telemetry frames.
func (e *Engine) UpdateFromTelemetry(frame *aegisv1.TelemetryFrame) {
	if frame == nil || frame.NodeId == "" {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	entry, err := e.getOrCreateEntryLocked(frame.NodeId)
	if err != nil {
		return
	}
	if frame.Hostname != "" {
		entry.summary.Hostname = frame.Hostname
	}
	if frame.KernelVersion != "" {
		entry.summary.KernelVersion = frame.KernelVersion
	}
	if frame.TimestampNs != 0 {
		entry.summary.LastSeenNs = frame.TimestampNs
	} else {
		entry.summary.LastSeenNs = uint64(time.Now().UnixNano())
	}
	if frame.AgentHealth != nil {
		entry.summary.AgentRssBytes = frame.AgentHealth.RssBytes
		entry.summary.AppliedGeneration = frame.AgentHealth.AppliedConfigGeneration
		entry.summary.ActiveRoutes = frame.AgentHealth.ActiveProxyRoutes
		entry.summary.ActiveSandboxes = frame.AgentHealth.ActiveSandboxes
	}
}

// GetDesiredState returns a cloned DesiredState snapshot for nodeID without registering phantom nodes.
func (e *Engine) GetDesiredState(nodeID string) (*aegisv1.DesiredState, error) {
	if nodeID == "" {
		return nil, fmt.Errorf("%w: empty node_id", ErrInvalidArgument)
	}
	e.mu.RLock()
	entry, ok := e.nodes[nodeID]
	if ok {
		snap := proto.Clone(entry.desired).(*aegisv1.DesiredState)
		e.mu.RUnlock()
		return snap, nil
	}
	e.mu.RUnlock()

	ds := &aegisv1.DesiredState{
		NodeId:              nodeID,
		Generation:          0,
		TelemetryIntervalMs: defaultTelemetryIntervalMs,
	}
	if _, err := CanonicalizeAndHash(ds); err != nil {
		return nil, err
	}
	return ds, nil
}

// SuggestedIntervalMs returns the configured telemetry interval for nodeID (0 if default/unset).
func (e *Engine) SuggestedIntervalMs(nodeID string) uint32 {
	e.mu.RLock()
	defer e.mu.RUnlock()
	entry, ok := e.nodes[nodeID]
	if !ok {
		return 0
	}
	return entry.desired.TelemetryIntervalMs
}

// ListNodes returns deterministically sorted NodeSummary snapshots across all known nodes.
func (e *Engine) ListNodes() []*aegisv1.NodeSummary {
	e.mu.RLock()
	out := make([]*aegisv1.NodeSummary, 0, len(e.nodes))
	for _, entry := range e.nodes {
		out = append(out, proto.Clone(entry.summary).(*aegisv1.NodeSummary))
	}
	e.mu.RUnlock()

	slices.SortFunc(out, func(a, b *aegisv1.NodeSummary) int {
		return cmp.Compare(a.NodeId, b.NodeId)
	})
	return out
}

// UpsertProxyRoute inserts or updates a proxy route for nodeID.
// If chaosTTL > 0 and Chaos.Enabled is true, an auto-reverting TTL timer is scheduled.
func (e *Engine) UpsertProxyRoute(nodeID string, route *aegisv1.ProxyRouteConfig, chaosTTL time.Duration) (*aegisv1.DesiredState, uint64, error) {
	if nodeID == "" {
		return nil, 0, fmt.Errorf("%w: node_id is required", ErrInvalidArgument)
	}
	if err := ValidateRouteConfig(route); err != nil {
		return nil, 0, err
	}
	if err := ValidateChaosTTL(chaosTTL); err != nil {
		return nil, 0, err
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	entry, created, err := e.getOrCreateEntryForWriteLocked(nodeID)
	if err != nil {
		return nil, 0, err
	}

	clonedRoute := proto.Clone(route).(*aegisv1.ProxyRouteConfig)
	hasTTL := chaosTTL > 0 && clonedRoute.Chaos != nil && clonedRoute.Chaos.Enabled
	var expiresAt time.Time
	if hasTTL {
		expiresAt = time.Now().Add(chaosTTL)
		clonedRoute.Chaos.ExpiresAtUnixMs = uint64(expiresAt.UnixMilli())
	} else if clonedRoute.Chaos != nil {
		clonedRoute.Chaos.ExpiresAtUnixMs = 0
	}

	err = e.applyAndCommitLocked(entry, func(next *aegisv1.DesiredState) error {
		for i, existing := range next.ProxyRoutes {
			if existing.RouteId == clonedRoute.RouteId {
				next.ProxyRoutes[i] = clonedRoute
				return nil
			}
		}
		if len(next.ProxyRoutes) >= MaxRoutesPerNode {
			return fmt.Errorf("%w: node %s exceeds maximum %d routes", ErrInvalidArgument, nodeID, MaxRoutesPerNode)
		}
		next.ProxyRoutes = append(next.ProxyRoutes, clonedRoute)
		return nil
	})
	if err != nil {
		if created {
			delete(e.nodes, nodeID)
		}
		return nil, 0, err
	}

	var expiresAtNs uint64
	if hasTTL {
		expiresAtNs = e.ttlMgr.ScheduleAt(nodeID, clonedRoute.RouteId, expiresAt, e.expireChaos)
	} else {
		e.ttlMgr.Cancel(nodeID, clonedRoute.RouteId)
	}
	return proto.Clone(entry.desired).(*aegisv1.DesiredState), expiresAtNs, nil
}

// InjectChaos atomically updates the ChaosPolicy on an existing proxy route under Engine.mu.
func (e *Engine) InjectChaos(nodeID, routeID string, chaos *aegisv1.ChaosPolicy, chaosTTL time.Duration) (*aegisv1.DesiredState, uint64, error) {
	if nodeID == "" || routeID == "" {
		return nil, 0, fmt.Errorf("%w: node_id and route_id are required", ErrInvalidArgument)
	}
	if err := ValidateChaosPolicy(chaos); err != nil {
		return nil, 0, err
	}
	if err := ValidateChaosTTL(chaosTTL); err != nil {
		return nil, 0, err
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	entry, ok := e.nodes[nodeID]
	if !ok {
		return nil, 0, ErrRouteNotFound
	}

	var clonedChaos *aegisv1.ChaosPolicy
	if chaos != nil {
		clonedChaos = proto.Clone(chaos).(*aegisv1.ChaosPolicy)
	} else {
		clonedChaos = &aegisv1.ChaosPolicy{}
	}
	hasTTL := chaosTTL > 0 && clonedChaos.Enabled
	var expiresAt time.Time
	if hasTTL {
		expiresAt = time.Now().Add(chaosTTL)
		clonedChaos.ExpiresAtUnixMs = uint64(expiresAt.UnixMilli())
	} else {
		clonedChaos.ExpiresAtUnixMs = 0
	}

	err := e.applyAndCommitLocked(entry, func(next *aegisv1.DesiredState) error {
		for _, rt := range next.ProxyRoutes {
			if rt.RouteId == routeID {
				rt.Chaos = clonedChaos
				return nil
			}
		}
		return ErrRouteNotFound
	})
	if err != nil {
		return nil, 0, err
	}

	var expiresAtNs uint64
	if hasTTL {
		expiresAtNs = e.ttlMgr.ScheduleAt(nodeID, routeID, expiresAt, e.expireChaos)
	} else {
		e.ttlMgr.Cancel(nodeID, routeID)
	}
	return proto.Clone(entry.desired).(*aegisv1.DesiredState), expiresAtNs, nil
}

// DeleteProxyRoute removes a proxy route from nodeID's desired state.
func (e *Engine) DeleteProxyRoute(nodeID, routeID string) (*aegisv1.DesiredState, error) {
	if nodeID == "" || routeID == "" {
		return nil, fmt.Errorf("%w: node_id and route_id are required", ErrInvalidArgument)
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	entry, created, err := e.getOrCreateEntryForWriteLocked(nodeID)
	if err != nil {
		return nil, err
	}

	err = e.applyAndCommitLocked(entry, func(next *aegisv1.DesiredState) error {
		filtered := next.ProxyRoutes[:0]
		for _, r := range next.ProxyRoutes {
			if r.RouteId != routeID {
				filtered = append(filtered, r)
			}
		}
		next.ProxyRoutes = filtered
		return nil
	})
	if err != nil {
		if created {
			delete(e.nodes, nodeID)
		}
		return nil, err
	}

	e.ttlMgr.Cancel(nodeID, routeID)
	return proto.Clone(entry.desired).(*aegisv1.DesiredState), nil
}

// UpsertSandbox inserts or updates a sandbox specification for nodeID.
func (e *Engine) UpsertSandbox(nodeID string, sb *aegisv1.SandboxSpec) (*aegisv1.DesiredState, error) {
	if nodeID == "" || sb == nil || sb.SandboxId == "" {
		return nil, fmt.Errorf("%w: node_id and sandbox.sandbox_id are required", ErrInvalidArgument)
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	entry, created, err := e.getOrCreateEntryForWriteLocked(nodeID)
	if err != nil {
		return nil, err
	}

	clonedSb := proto.Clone(sb).(*aegisv1.SandboxSpec)
	err = e.applyAndCommitLocked(entry, func(next *aegisv1.DesiredState) error {
		for i, existing := range next.Sandboxes {
			if existing.SandboxId == clonedSb.SandboxId {
				next.Sandboxes[i] = clonedSb
				return nil
			}
		}
		next.Sandboxes = append(next.Sandboxes, clonedSb)
		return nil
	})
	if err != nil {
		if created {
			delete(e.nodes, nodeID)
		}
		return nil, err
	}
	return proto.Clone(entry.desired).(*aegisv1.DesiredState), nil
}

// DeleteSandbox removes a sandbox specification from nodeID's desired state.
func (e *Engine) DeleteSandbox(nodeID, sandboxID string) (*aegisv1.DesiredState, error) {
	if nodeID == "" || sandboxID == "" {
		return nil, fmt.Errorf("%w: node_id and sandbox_id are required", ErrInvalidArgument)
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	entry, created, err := e.getOrCreateEntryForWriteLocked(nodeID)
	if err != nil {
		return nil, err
	}

	err = e.applyAndCommitLocked(entry, func(next *aegisv1.DesiredState) error {
		filtered := next.Sandboxes[:0]
		for _, sb := range next.Sandboxes {
			if sb.SandboxId != sandboxID {
				filtered = append(filtered, sb)
			}
		}
		next.Sandboxes = filtered
		return nil
	})
	if err != nil {
		if created {
			delete(e.nodes, nodeID)
		}
		return nil, err
	}
	return proto.Clone(entry.desired).(*aegisv1.DesiredState), nil
}

// SendSandboxSignal dispatches an immediate SandboxSignal command to a connected agent.
func (e *Engine) SendSandboxSignal(nodeID, sandboxID string, sig aegisv1.SandboxSignalType) error {
	if nodeID == "" || sandboxID == "" || sig == aegisv1.SandboxSignalType_SANDBOX_SIGNAL_UNSPECIFIED {
		return fmt.Errorf("%w: node_id, sandbox_id, and signal are required", ErrInvalidArgument)
	}

	e.mu.RLock()
	entry, ok := e.nodes[nodeID]
	if !ok || entry.session == nil {
		e.mu.RUnlock()
		return ErrNodeNotConnected
	}
	cmd := &aegisv1.HubControlCommand{
		CommandId:  fmt.Sprintf("cmd-%d", e.nextCmdID.Add(1)),
		IssuedAtNs: uint64(time.Now().UnixNano()),
		Payload: &aegisv1.HubControlCommand_SandboxSignal{
			SandboxSignal: &aegisv1.SandboxSignal{
				SandboxId: sandboxID,
				Signal:    sig,
			},
		},
	}
	select {
	case entry.session.cmdCh <- cmd:
		e.mu.RUnlock()
		return nil
	default:
		e.mu.RUnlock()
		return fmt.Errorf("control command buffer full for node %s", nodeID)
	}
}

// ActiveChaosTTLs returns all currently active auto-reverting chaos timers.
func (e *Engine) ActiveChaosTTLs() []ChaosTTLInfo {
	return e.ttlMgr.Active()
}

// ActiveChaosCount returns the count of active chaos TTL timers.
func (e *Engine) ActiveChaosCount() int {
	return e.ttlMgr.Count()
}

func (e *Engine) expireChaos(nodeID, routeID string) {
	e.mu.Lock()
	defer e.mu.Unlock()

	entry, ok := e.nodes[nodeID]
	if !ok {
		return
	}
	changed := false
	err := e.applyAndCommitLocked(entry, func(next *aegisv1.DesiredState) error {
		for _, r := range next.ProxyRoutes {
			if r.RouteId == routeID && r.Chaos != nil && r.Chaos.Enabled {
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: false}
				changed = true
				break
			}
		}
		return nil
	})
	if !changed {
		return
	}
	if err != nil {
		e.logger.Error("failed to revert expired chaos rule",
			"node_id", nodeID,
			"route_id", routeID,
			"err", err,
		)
	} else {
		e.logger.Info("auto-reverted expired chaos rule",
			"node_id", nodeID,
			"route_id", routeID,
			"generation", entry.desired.Generation,
		)
	}
}

func (e *Engine) getOrCreateEntryForWriteLocked(nodeID string) (*nodeEntry, bool, error) {
	if entry, ok := e.nodes[nodeID]; ok {
		return entry, false, nil
	}
	entry, err := e.getOrCreateEntryLocked(nodeID)
	if err != nil {
		return nil, false, err
	}
	return entry, true, nil
}

func (e *Engine) applyAndCommitLocked(entry *nodeEntry, mutate func(ds *aegisv1.DesiredState) error) error {
	next := proto.Clone(entry.desired).(*aegisv1.DesiredState)
	if err := mutate(next); err != nil {
		return err
	}

	oldHash := entry.desired.ConfigHash
	newHash, err := CanonicalizeAndHash(next)
	if err != nil {
		return err
	}
	// Generation fencing: only increment generation on actual config drift.
	if newHash == oldHash {
		return nil
	}

	next.Generation++
	if e.store != nil {
		if err := e.store.SaveDesiredState(next); err != nil {
			return fmt.Errorf("persist desired state: %w", err)
		}
	}

	entry.desired = next
	entry.summary.DesiredGeneration = next.Generation
	e.enqueueApplyStateLocked(entry)
	return nil
}

func (e *Engine) enqueueApplyStateLocked(entry *nodeEntry) {
	if entry.session == nil {
		return
	}
	cmd := &aegisv1.HubControlCommand{
		CommandId:  fmt.Sprintf("cmd-%d", e.nextCmdID.Add(1)),
		IssuedAtNs: uint64(time.Now().UnixNano()),
		Payload: &aegisv1.HubControlCommand_ApplyState{
			ApplyState: proto.Clone(entry.desired).(*aegisv1.DesiredState),
		},
	}
	select {
	case entry.session.cmdCh <- cmd:
	default:
		// If channel is full, drain oldest pending ApplyState or drop oldest command so latest state wins.
		select {
		case <-entry.session.cmdCh:
		default:
		}
		select {
		case entry.session.cmdCh <- cmd:
		default:
			e.logger.Warn("dropped ApplyState command for slow control stream", "node_id", entry.desired.NodeId)
		}
	}
}
