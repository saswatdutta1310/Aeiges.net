package store

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/dgraph-io/badger/v4"
	"google.golang.org/protobuf/proto"
)

var ErrNotFound = errors.New("store: key not found")

const (
	defaultMetricsTTL     = 24 * time.Hour
	defaultFlowsTTL       = 6 * time.Hour
	defaultSandboxTTL     = 24 * time.Hour
	defaultGCInterval     = 5 * time.Minute
	defaultRollupInterval = 1 * time.Second
)

// Config configures the BadgerDB cold-path store.
type Config struct {
	Dir            string
	InMemory       bool
	MetricsTTL     time.Duration
	FlowsTTL       time.Duration
	SandboxTTL     time.Duration
	GCInterval     time.Duration
	RollupInterval time.Duration
	Logger         *slog.Logger
}

func (c Config) withDefaults() Config {
	if c.MetricsTTL <= 0 {
		c.MetricsTTL = defaultMetricsTTL
	}
	if c.FlowsTTL <= 0 {
		c.FlowsTTL = defaultFlowsTTL
	}
	if c.SandboxTTL <= 0 {
		c.SandboxTTL = defaultSandboxTTL
	}
	if c.GCInterval <= 0 {
		c.GCInterval = defaultGCInterval
	}
	if c.RollupInterval <= 0 {
		c.RollupInterval = defaultRollupInterval
	}
	if c.Logger == nil {
		c.Logger = slog.Default()
	}
	return c
}

// Store persists 1s host rollups, flow events, sandbox transitions, and desired states in BadgerDB.
type Store struct {
	db     *badger.DB
	cfg    Config
	cancel context.CancelFunc
	wg     sync.WaitGroup
	closed atomic.Bool

	rollupMu      sync.Mutex
	lastRollupNs  map[string]uint64
	lastSandboxSt map[string]aegisv1.SandboxLifecycleState
}

// Open initializes BadgerDB and starts the background RunValueLogGC(0.5) ticker.
func Open(ctx context.Context, cfg Config) (*Store, error) {
	cfg = cfg.withDefaults()

	var opts badger.Options
	if cfg.InMemory || cfg.Dir == "" {
		opts = badger.DefaultOptions("").WithInMemory(true)
	} else {
		opts = badger.DefaultOptions(cfg.Dir)
	}
	opts = opts.WithLogger(nil) // keep stdout clean; operational errors logged via slog

	db, err := badger.Open(opts)
	if err != nil {
		return nil, fmt.Errorf("open badger db: %w", err)
	}

	gcCtx, cancel := context.WithCancel(ctx)
	s := &Store{
		db:            db,
		cfg:           cfg,
		cancel:        cancel,
		lastRollupNs:  make(map[string]uint64),
		lastSandboxSt: make(map[string]aegisv1.SandboxLifecycleState),
	}

	s.wg.Add(1)
	go s.gcLoop(gcCtx)

	return s, nil
}

func (s *Store) gcLoop(ctx context.Context) {
	defer s.wg.Done()
	ticker := time.NewTicker(s.cfg.GCInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.RunGC()
		}
	}
}

// RunGC triggers BadgerDB value log garbage collection at discardRatio=0.5.
func (s *Store) RunGC() {
	if s.cfg.InMemory || s.closed.Load() {
		return
	}
	for i := 0; i < 8; i++ {
		err := s.db.RunValueLogGC(0.5)
		if err != nil {
			if !errors.Is(err, badger.ErrNoRewrite) {
				s.cfg.Logger.Warn("badger value log gc error", "err", err)
			}
			return
		}
	}
}

// Close stops the background GC goroutine and closes BadgerDB.
func (s *Store) Close() error {
	if !s.closed.CompareAndSwap(false, true) {
		return nil
	}
	s.cancel()
	s.wg.Wait()
	if err := s.db.Close(); err != nil {
		return fmt.Errorf("close badger db: %w", err)
	}
	return nil
}

// SaveMetricRollup persists a 1s host rollup if RollupInterval has elapsed for the node.
// Returns (true, nil) when written or (false, nil) when throttled.
func (s *Store) SaveMetricRollup(nodeID string, frame *aegisv1.TelemetryFrame) (bool, error) {
	if frame == nil || nodeID == "" {
		return false, nil
	}
	tsNs := frame.TimestampNs
	if tsNs == 0 {
		tsNs = uint64(time.Now().UnixNano())
	}

	s.rollupMu.Lock()
	last := s.lastRollupNs[nodeID]
	intervalNs := uint64(s.cfg.RollupInterval.Nanoseconds())
	if last != 0 && (tsNs == last || (tsNs > last && tsNs-last < intervalNs)) {
		s.rollupMu.Unlock()
		return false, nil
	}
	s.rollupMu.Unlock()

	rollup := &aegisv1.TelemetryFrame{
		NodeId:        frame.NodeId,
		Hostname:      frame.Hostname,
		KernelVersion: frame.KernelVersion,
		Seq:           frame.Seq,
		TimestampNs:   tsNs,
		Host:          frame.Host,
		ProxyStats:    frame.ProxyStats,
		AgentHealth:   frame.AgentHealth,
	}
	if err := s.SaveMetric(nodeID, rollup); err != nil {
		return false, err
	}

	s.rollupMu.Lock()
	if tsNs > s.lastRollupNs[nodeID] {
		s.lastRollupNs[nodeID] = tsNs
	}
	s.rollupMu.Unlock()
	return true, nil
}

// SaveMetric persists a TelemetryFrame directly under `metric/<node>/<unix_ns_be>` with MetricsTTL.
func (s *Store) SaveMetric(nodeID string, frame *aegisv1.TelemetryFrame) error {
	if frame == nil || nodeID == "" {
		return nil
	}
	tsNs := frame.TimestampNs
	if tsNs == 0 {
		tsNs = uint64(time.Now().UnixNano())
	}
	data, err := proto.Marshal(frame)
	if err != nil {
		return fmt.Errorf("marshal metric frame: %w", err)
	}
	key := MetricKey(nodeID, tsNs)
	err = s.db.Update(func(txn *badger.Txn) error {
		return txn.SetEntry(badger.NewEntry(key, data).WithTTL(s.cfg.MetricsTTL))
	})
	if err != nil {
		return fmt.Errorf("write metric to badger: %w", err)
	}
	return nil
}

// SaveFlowEvents persists a batch of ProxyFlowEvent entries with FlowsTTL.
func (s *Store) SaveFlowEvents(nodeID string, flows []*aegisv1.ProxyFlowEvent) error {
	if len(flows) == 0 || nodeID == "" {
		return nil
	}
	wb := s.db.NewWriteBatch()
	defer wb.Cancel()

	fallbackNs := uint64(time.Now().UnixNano())
	for i, flow := range flows {
		if flow == nil {
			continue
		}
		tsNs := flow.TimestampNs
		if tsNs == 0 {
			tsNs = fallbackNs
		}
		flowID := flow.FlowId
		if flowID == 0 {
			flowID = uint64(i + 1)
		}
		data, err := proto.Marshal(flow)
		if err != nil {
			return fmt.Errorf("marshal flow event: %w", err)
		}
		key := FlowEventKey(nodeID, tsNs, flowID)
		if err := wb.SetEntry(badger.NewEntry(key, data).WithTTL(s.cfg.FlowsTTL)); err != nil {
			return fmt.Errorf("batch set flow event: %w", err)
		}
	}
	if err := wb.Flush(); err != nil {
		return fmt.Errorf("flush flow events: %w", err)
	}
	return nil
}

// SaveSandboxTransitions persists SandboxStatus entries whenever a sandbox's lifecycle state changes.
func (s *Store) SaveSandboxTransitions(nodeID string, tsNs uint64, sandboxes []*aegisv1.SandboxStatus) error {
	if len(sandboxes) == 0 || nodeID == "" {
		return nil
	}
	if tsNs == 0 {
		tsNs = uint64(time.Now().UnixNano())
	}

	var changed []*aegisv1.SandboxStatus
	s.rollupMu.Lock()
	for _, sb := range sandboxes {
		if sb == nil || sb.SandboxId == "" {
			continue
		}
		mapKey := nodeID + "\x00" + sb.SandboxId
		prev, ok := s.lastSandboxSt[mapKey]
		if !ok || prev != sb.State {
			changed = append(changed, sb)
		}
	}
	s.rollupMu.Unlock()

	if len(changed) == 0 {
		return nil
	}

	wb := s.db.NewWriteBatch()
	defer wb.Cancel()
	for _, sb := range changed {
		data, err := proto.Marshal(sb)
		if err != nil {
			return fmt.Errorf("marshal sandbox status: %w", err)
		}
		key := SandboxKey(nodeID, tsNs, sb.SandboxId)
		if err := wb.SetEntry(badger.NewEntry(key, data).WithTTL(s.cfg.SandboxTTL)); err != nil {
			return fmt.Errorf("batch set sandbox status: %w", err)
		}
	}
	if err := wb.Flush(); err != nil {
		return fmt.Errorf("flush sandbox transitions: %w", err)
	}

	s.rollupMu.Lock()
	for _, sb := range changed {
		s.lastSandboxSt[nodeID+"\x00"+sb.SandboxId] = sb.State
	}
	s.rollupMu.Unlock()
	return nil
}

// SaveDesiredState persists the authoritative DesiredState for a node without TTL.
func (s *Store) SaveDesiredState(state *aegisv1.DesiredState) error {
	if state == nil || state.NodeId == "" {
		return fmt.Errorf("save desired state: missing node_id")
	}
	data, err := proto.Marshal(state)
	if err != nil {
		return fmt.Errorf("marshal desired state: %w", err)
	}
	key := DesiredStateKey(state.NodeId)
	if err := s.db.Update(func(txn *badger.Txn) error {
		return txn.Set(key, data)
	}); err != nil {
		return fmt.Errorf("write desired state: %w", err)
	}
	return nil
}

// LoadDesiredState retrieves the persisted DesiredState for a node, or ErrNotFound.
func (s *Store) LoadDesiredState(nodeID string) (*aegisv1.DesiredState, error) {
	if nodeID == "" {
		return nil, ErrNotFound
	}
	var out aegisv1.DesiredState
	err := s.db.View(func(txn *badger.Txn) error {
		item, err := txn.Get(DesiredStateKey(nodeID))
		if err != nil {
			return err
		}
		return item.Value(func(val []byte) error {
			return proto.Unmarshal(val, &out)
		})
	})
	if errors.Is(err, badger.ErrKeyNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("load desired state: %w", err)
	}
	return &out, nil
}

// ListDesiredStates loads all persisted node desired states from BadgerDB.
func (s *Store) ListDesiredStates() ([]*aegisv1.DesiredState, error) {
	prefix := DesiredStatePrefix()
	var states []*aegisv1.DesiredState

	err := s.db.View(func(txn *badger.Txn) error {
		opts := badger.DefaultIteratorOptions
		opts.Prefix = prefix
		it := txn.NewIterator(opts)
		defer it.Close()

		for it.Seek(prefix); it.ValidForPrefix(prefix); it.Next() {
			var st aegisv1.DesiredState
			if err := it.Item().Value(func(val []byte) error {
				return proto.Unmarshal(val, &st)
			}); err != nil {
				return err
			}
			states = append(states, &st)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("list desired states: %w", err)
	}
	return states, nil
}

// QueryMetrics returns TelemetryFrame rollups for nodeID within [fromNs, toNs] in reverse chronological order.
// A zero toNs means unbounded upper timestamp; limit <= 0 defaults to 100.
func (s *Store) QueryMetrics(nodeID string, fromNs, toNs uint64, limit int) ([]*aegisv1.TelemetryFrame, error) {
	if limit <= 0 {
		limit = 100
	}
	prefix := MetricPrefix(nodeID)
	seekKey := buildUpperBoundKey(prefix, toNs)
	var frames []*aegisv1.TelemetryFrame

	err := s.db.View(func(txn *badger.Txn) error {
		opts := badger.DefaultIteratorOptions
		opts.Reverse = true
		opts.Prefix = prefix
		it := txn.NewIterator(opts)
		defer it.Close()

		for it.Seek(seekKey); it.ValidForPrefix(prefix); it.Next() {
			key := it.Item().Key()
			_, tsNs, err := DecodeTimestampKey(key, prefixMetric)
			if err != nil {
				continue
			}
			if toNs > 0 && tsNs > toNs {
				continue
			}
			if fromNs > 0 && tsNs < fromNs {
				break
			}
			var frame aegisv1.TelemetryFrame
			if err := it.Item().Value(func(val []byte) error {
				return proto.Unmarshal(val, &frame)
			}); err != nil {
				return err
			}
			frames = append(frames, &frame)
			if len(frames) >= limit {
				break
			}
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("query metrics: %w", err)
	}
	return frames, nil
}

// QueryFlows returns ProxyFlowEvent records for nodeID within [fromNs, toNs] in reverse chronological order.
func (s *Store) QueryFlows(nodeID string, fromNs, toNs uint64, limit int) ([]*aegisv1.ProxyFlowEvent, error) {
	if limit <= 0 {
		limit = 100
	}
	prefix := FlowPrefix(nodeID)
	seekKey := buildUpperBoundKey(prefix, toNs)
	var flows []*aegisv1.ProxyFlowEvent

	err := s.db.View(func(txn *badger.Txn) error {
		opts := badger.DefaultIteratorOptions
		opts.Reverse = true
		opts.Prefix = prefix
		it := txn.NewIterator(opts)
		defer it.Close()

		for it.Seek(seekKey); it.ValidForPrefix(prefix); it.Next() {
			key := it.Item().Key()
			_, tsNs, err := DecodeTimestampKey(key, prefixFlow)
			if err != nil {
				continue
			}
			if toNs > 0 && tsNs > toNs {
				continue
			}
			if fromNs > 0 && tsNs < fromNs {
				break
			}
			var flow aegisv1.ProxyFlowEvent
			if err := it.Item().Value(func(val []byte) error {
				return proto.Unmarshal(val, &flow)
			}); err != nil {
				return err
			}
			flows = append(flows, &flow)
			if len(flows) >= limit {
				break
			}
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("query flows: %w", err)
	}
	return flows, nil
}

// QuerySandboxes returns recent SandboxStatus transitions for nodeID in reverse chronological order.
func (s *Store) QuerySandboxes(nodeID string, limit int) ([]*aegisv1.SandboxStatus, error) {
	if limit <= 0 {
		limit = 100
	}
	prefix := SandboxPrefix(nodeID)
	seekKey := buildUpperBoundKey(prefix, 0)
	var out []*aegisv1.SandboxStatus

	err := s.db.View(func(txn *badger.Txn) error {
		opts := badger.DefaultIteratorOptions
		opts.Reverse = true
		opts.Prefix = prefix
		it := txn.NewIterator(opts)
		defer it.Close()

		for it.Seek(seekKey); it.ValidForPrefix(prefix); it.Next() {
			var sb aegisv1.SandboxStatus
			if err := it.Item().Value(func(val []byte) error {
				return proto.Unmarshal(val, &sb)
			}); err != nil {
				return err
			}
			out = append(out, &sb)
			if len(out) >= limit {
				break
			}
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("query sandboxes: %w", err)
	}
	return out, nil
}

func buildUpperBoundKey(prefix []byte, toNs uint64) []byte {
	base := slices.Clone(prefix)
	if toNs == 0 {
		return append(base, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)
	}
	tsBytes := make([]byte, 8)
	binary.BigEndian.PutUint64(tsBytes, toNs)
	base = append(base, tsBytes...)
	return append(base, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)
}
