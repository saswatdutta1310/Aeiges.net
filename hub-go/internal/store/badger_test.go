package store

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
)

func TestKeyEncodingAndOrdering(t *testing.T) {
	k1 := FlowKey("node-1", 100)
	k2 := FlowKey("node-1", 1000000)
	k3 := FlowKey("node-1", 1<<62)

	if !(bytes.Compare(k1, k2) < 0 && bytes.Compare(k2, k3) < 0) {
		t.Fatalf("expected big-endian keys to sort chronologically: %x < %x < %x", k1, k2, k3)
	}

	node, ts, err := DecodeTimestampKey(k2, prefixFlow)
	if err != nil {
		t.Fatalf("DecodeTimestampKey failed: %v", err)
	}
	if node != "node-1" || ts != 1000000 {
		t.Fatalf("decoded (%q, %d), want (%q, %d)", node, ts, "node-1", 1000000)
	}

	fe := FlowEventKey("node-1", 424242, 77)
	node, ts, err = DecodeTimestampKey(fe, prefixFlow)
	if err != nil {
		t.Fatalf("DecodeTimestampKey on FlowEventKey failed: %v", err)
	}
	if node != "node-1" || ts != 424242 {
		t.Fatalf("decoded (%q, %d), want (%q, %d)", node, ts, "node-1", 424242)
	}

	mk := MetricKey("node-a", 999999)
	node, ts, err = DecodeTimestampKey(mk, prefixMetric)
	if err != nil {
		t.Fatalf("DecodeTimestampKey on MetricKey failed: %v", err)
	}
	if node != "node-a" || ts != 999999 {
		t.Fatalf("decoded (%q, %d), want (%q, %d)", node, ts, "node-a", 999999)
	}
}

func TestStoreMetricsRollupAndQueries(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Config{
		InMemory:       true,
		RollupInterval: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("Open store: %v", err)
	}
	defer st.Close()

	baseNs := uint64(1_700_000_000_000_000_000)
	// First tick writes, +100ms tick is throttled, +1s tick writes.
	wrote1, err := st.SaveMetricRollup("node-1", &aegisv1.TelemetryFrame{
		NodeId:      "node-1",
		Seq:         1,
		TimestampNs: baseNs,
		Host:        &aegisv1.HostMetrics{CpuUsagePercent: 12.5},
	})
	if err != nil || !wrote1 {
		t.Fatalf("expected first rollup write, wrote=%v err=%v", wrote1, err)
	}

	wrote2, err := st.SaveMetricRollup("node-1", &aegisv1.TelemetryFrame{
		NodeId:      "node-1",
		Seq:         2,
		TimestampNs: baseNs + uint64(100*time.Millisecond),
		Host:        &aegisv1.HostMetrics{CpuUsagePercent: 15.0},
	})
	if err != nil || wrote2 {
		t.Fatalf("expected 100ms tick to be throttled, wrote=%v err=%v", wrote2, err)
	}

	wrote3, err := st.SaveMetricRollup("node-1", &aegisv1.TelemetryFrame{
		NodeId:      "node-1",
		Seq:         11,
		TimestampNs: baseNs + uint64(1*time.Second),
		Host:        &aegisv1.HostMetrics{CpuUsagePercent: 25.0},
	})
	if err != nil || !wrote3 {
		t.Fatalf("expected 1s rollup write, wrote=%v err=%v", wrote3, err)
	}

	frames, err := st.QueryMetrics("node-1", 0, 0, 10)
	if err != nil {
		t.Fatalf("QueryMetrics: %v", err)
	}
	if len(frames) != 2 {
		t.Fatalf("got %d frames, want 2", len(frames))
	}
	if frames[0].Seq != 11 || frames[1].Seq != 1 {
		t.Fatalf("unexpected reverse chronological order: seqs [%d, %d]", frames[0].Seq, frames[1].Seq)
	}

	// Range filter
	rangeFrames, err := st.QueryMetrics("node-1", baseNs, baseNs+uint64(500*time.Millisecond), 10)
	if err != nil {
		t.Fatalf("QueryMetrics range: %v", err)
	}
	if len(rangeFrames) != 1 || rangeFrames[0].Seq != 1 {
		t.Fatalf("unexpected range result: %+v", rangeFrames)
	}
}

func TestStoreFlowsSandboxAndDesiredState(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Config{InMemory: true})
	if err != nil {
		t.Fatalf("Open store: %v", err)
	}
	defer st.Close()

	err = st.SaveFlowEvents("node-1", []*aegisv1.ProxyFlowEvent{
		{FlowId: 1, TimestampNs: 1000, RouteId: "r1", HttpStatus: 200},
		{FlowId: 2, TimestampNs: 1000, RouteId: "r1", HttpStatus: 503, Dropped: true},
		{FlowId: 3, TimestampNs: 2000, RouteId: "r2", HttpStatus: 200},
	})
	if err != nil {
		t.Fatalf("SaveFlowEvents: %v", err)
	}
	flows, err := st.QueryFlows("node-1", 0, 0, 10)
	if err != nil {
		t.Fatalf("QueryFlows: %v", err)
	}
	if len(flows) != 3 {
		t.Fatalf("got %d flows, want 3", len(flows))
	}
	if flows[0].FlowId != 3 {
		t.Fatalf("expected newest flow_id 3 first, got %d", flows[0].FlowId)
	}

	// Sandbox transitions only persist on state change
	err = st.SaveSandboxTransitions("node-1", 100, []*aegisv1.SandboxStatus{
		{SandboxId: "sb-1", State: aegisv1.SandboxLifecycleState_SANDBOX_LIFECYCLE_RUNNING},
	})
	if err != nil {
		t.Fatalf("SaveSandboxTransitions 1: %v", err)
	}
	err = st.SaveSandboxTransitions("node-1", 200, []*aegisv1.SandboxStatus{
		{SandboxId: "sb-1", State: aegisv1.SandboxLifecycleState_SANDBOX_LIFECYCLE_RUNNING},
	})
	if err != nil {
		t.Fatalf("SaveSandboxTransitions 2: %v", err)
	}
	err = st.SaveSandboxTransitions("node-1", 300, []*aegisv1.SandboxStatus{
		{SandboxId: "sb-1", State: aegisv1.SandboxLifecycleState_SANDBOX_LIFECYCLE_EXITED, ExitCode: 0},
	})
	if err != nil {
		t.Fatalf("SaveSandboxTransitions 3: %v", err)
	}
	sbs, err := st.QuerySandboxes("node-1", 10)
	if err != nil {
		t.Fatalf("QuerySandboxes: %v", err)
	}
	if len(sbs) != 2 {
		t.Fatalf("got %d sandbox transitions, want 2", len(sbs))
	}

	// DesiredState CRUD
	if _, err := st.LoadDesiredState("missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	desired := &aegisv1.DesiredState{
		NodeId:     "node-1",
		Generation: 3,
		ConfigHash: "abc123",
	}
	if err := st.SaveDesiredState(desired); err != nil {
		t.Fatalf("SaveDesiredState: %v", err)
	}
	got, err := st.LoadDesiredState("node-1")
	if err != nil {
		t.Fatalf("LoadDesiredState: %v", err)
	}
	if got.Generation != 3 || got.ConfigHash != "abc123" {
		t.Fatalf("unexpected desired state: %+v", got)
	}
	all, err := st.ListDesiredStates()
	if err != nil || len(all) != 1 {
		t.Fatalf("ListDesiredStates: len=%d err=%v", len(all), err)
	}
}

func TestStoreTTLExpirationAndDiskGC(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, Config{
		Dir:        dir,
		MetricsTTL: 50 * time.Millisecond,
		FlowsTTL:   50 * time.Millisecond,
		GCInterval: 20 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("Open disk store: %v", err)
	}
	defer st.Close()

	if err := st.SaveMetric("node-ttl", &aegisv1.TelemetryFrame{
		NodeId:      "node-ttl",
		Seq:         1,
		TimestampNs: 12345,
	}); err != nil {
		t.Fatalf("SaveMetric: %v", err)
	}

	time.Sleep(120 * time.Millisecond)
	st.RunGC()

	frames, err := st.QueryMetrics("node-ttl", 0, 0, 10)
	if err != nil {
		t.Fatalf("QueryMetrics after TTL: %v", err)
	}
	if len(frames) != 0 {
		t.Fatalf("expected expired metric to be gone, got %d", len(frames))
	}
}

func TestKeySanitizeDoesNotCollide(t *testing.T) {
	kSlash := MetricKey("a/b", 100)
	kUnder := MetricKey("a_b", 100)
	if bytes.Equal(kSlash, kUnder) {
		t.Fatalf("expected distinct keys for a/b and a_b, both gave %q", kSlash)
	}
}
