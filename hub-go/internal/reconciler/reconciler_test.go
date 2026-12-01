package reconciler

import (
	"context"
	"testing"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/store"
)

func TestCanonicalHashingAndGenerationFencing(t *testing.T) {
	st, err := store.Open(context.Background(), store.Config{InMemory: true})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	eng, err := NewEngine(st, nil)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer eng.Stop()

	rA := &aegisv1.ProxyRouteConfig{
		RouteId:      "route-a",
		ListenAddr:   "127.0.0.1:8081",
		UpstreamAddr: "127.0.0.1:9001",
		Protocol:     aegisv1.ProxyProtocol_PROXY_PROTOCOL_HTTP,
		Enabled:      true,
	}
	rB := &aegisv1.ProxyRouteConfig{
		RouteId:      "route-b",
		ListenAddr:   "127.0.0.1:8082",
		UpstreamAddr: "127.0.0.1:9002",
		Protocol:     aegisv1.ProxyProtocol_PROXY_PROTOCOL_TCP,
		Enabled:      true,
	}

	// Insert B then A; canonical order must always be [route-a, route-b].
	ds1, _, err := eng.UpsertProxyRoute("node-1", rB, 0)
	if err != nil {
		t.Fatalf("UpsertProxyRoute B: %v", err)
	}
	ds2, _, err := eng.UpsertProxyRoute("node-1", rA, 0)
	if err != nil {
		t.Fatalf("UpsertProxyRoute A: %v", err)
	}
	if ds2.Generation != 2 {
		t.Fatalf("Generation = %d, want 2", ds2.Generation)
	}
	if ds2.ProxyRoutes[0].RouteId != "route-a" || ds2.ProxyRoutes[1].RouteId != "route-b" {
		t.Fatalf("routes not sorted canonically: %v, %v", ds2.ProxyRoutes[0].RouteId, ds2.ProxyRoutes[1].RouteId)
	}

	// Idempotent upsert must NOT bump generation (fencing).
	ds3, _, err := eng.UpsertProxyRoute("node-1", rA, 0)
	if err != nil {
		t.Fatalf("UpsertProxyRoute A idempotent: %v", err)
	}
	if ds3.Generation != ds2.Generation || ds3.ConfigHash != ds2.ConfigHash {
		t.Fatalf("expected fenced generation %d (hash %s), got gen=%d hash=%s",
			ds2.Generation, ds2.ConfigHash, ds3.Generation, ds3.ConfigHash)
	}
	_ = ds1

	// Separate engine hydrated from store must produce identical hash for [A, B]
	eng2, err := NewEngine(st, nil)
	if err != nil {
		t.Fatalf("NewEngine hydrate: %v", err)
	}
	defer eng2.Stop()

	hydrated, err := eng2.GetDesiredState("node-1")
	if err != nil {
		t.Fatalf("GetDesiredState: %v", err)
	}
	if hydrated.ConfigHash != ds2.ConfigHash || hydrated.Generation != 2 {
		t.Fatalf("hydrated mismatch: got gen=%d hash=%s, want gen=2 hash=%s",
			hydrated.Generation, hydrated.ConfigHash, ds2.ConfigHash)
	}
}

func TestDriftDetectionOnAgentHelloAndChaosTTLAutoRevert(t *testing.T) {
	eng, err := NewEngine(nil, nil)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer eng.Stop()

	// Seed desired state before agent connects.
	ds, expNs, err := eng.UpsertProxyRoute("node-1", &aegisv1.ProxyRouteConfig{
		RouteId:      "api",
		ListenAddr:   ":7000",
		UpstreamAddr: ":7001",
		Enabled:      true,
		Chaos: &aegisv1.ChaosPolicy{
			Enabled: true,
			Latency: &aegisv1.LatencyFault{Probability: 1.0, DelayMs: 250},
		},
	}, 80*time.Millisecond)
	if err != nil {
		t.Fatalf("UpsertProxyRoute: %v", err)
	}
	if expNs == 0 || eng.ActiveChaosCount() != 1 {
		t.Fatalf("expected active chaos TTL, expNs=%d count=%d", expNs, eng.ActiveChaosCount())
	}
	if ds.ProxyRoutes[0].Chaos.GetExpiresAtUnixMs() == 0 {
		t.Fatalf("expected Chaos.ExpiresAtUnixMs to be set when TTL is given")
	}

	// Agent connects with stale config hash -> immediate ApplyState command queued.
	cmdCh, unreg, err := eng.RegisterAgent("node-1", "arch-host", &aegisv1.AgentHello{
		AppliedGeneration: 0,
		AppliedConfigHash: "stale-hash",
	})
	if err != nil {
		t.Fatalf("RegisterAgent: %v", err)
	}
	defer unreg()

	select {
	case cmd := <-cmdCh:
		apply := cmd.GetApplyState()
		if apply == nil || apply.ConfigHash != ds.ConfigHash {
			t.Fatalf("expected initial ApplyState with hash %s, got %+v", ds.ConfigHash, cmd)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for drift ApplyState command")
	}

	// Wait for chaos TTL auto-revert -> generation bumps and ApplyState pushed with chaos disabled.
	select {
	case cmd := <-cmdCh:
		apply := cmd.GetApplyState()
		if apply == nil {
			t.Fatalf("expected ApplyState on chaos expiry, got %+v", cmd)
		}
		if apply.Generation != ds.Generation+1 {
			t.Fatalf("expected generation %d after chaos revert, got %d", ds.Generation+1, apply.Generation)
		}
		if apply.ProxyRoutes[0].Chaos == nil || apply.ProxyRoutes[0].Chaos.Enabled {
			t.Fatalf("expected chaos to be disabled after TTL expiry, got %+v", apply.ProxyRoutes[0].Chaos)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("timed out waiting for auto-revert ApplyState command")
	}

	if eng.ActiveChaosCount() != 0 {
		t.Fatalf("expected 0 active chaos TTLs after expiry, got %d", eng.ActiveChaosCount())
	}
}

func TestGetDesiredStateNoPhantomNodeAndHydratesChaosTTLs(t *testing.T) {
	st, err := store.Open(context.Background(), store.Config{InMemory: true})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	eng1, err := NewEngine(st, nil)
	if err != nil {
		t.Fatalf("NewEngine 1: %v", err)
	}
	// Reading desired state for an unknown node must not register it as a phantom node.
	if _, err := eng1.GetDesiredState("ghost-node"); err != nil {
		t.Fatalf("GetDesiredState ghost: %v", err)
	}
	if got := eng1.ListNodes(); len(got) != 0 {
		t.Fatalf("expected 0 nodes after read-only GetDesiredState, got %d", len(got))
	}

	_, _, err = eng1.UpsertProxyRoute("node-hydrate", &aegisv1.ProxyRouteConfig{
		RouteId:      "r1",
		ListenAddr:   ":8000",
		UpstreamAddr: ":9000",
		Enabled:      true,
		Chaos: &aegisv1.ChaosPolicy{
			Enabled: true,
			Latency: &aegisv1.LatencyFault{Probability: 1, DelayMs: 50},
		},
	}, 150*time.Millisecond)
	if err != nil {
		t.Fatalf("UpsertProxyRoute: %v", err)
	}
	eng1.Stop()

	// NewEngine hydrated from store must reschedule unexpired chaos TTL timers.
	eng2, err := NewEngine(st, nil)
	if err != nil {
		t.Fatalf("NewEngine 2: %v", err)
	}
	defer eng2.Stop()

	if eng2.ActiveChaosCount() != 1 {
		t.Fatalf("expected hydrated active chaos TTL count = 1, got %d", eng2.ActiveChaosCount())
	}
	time.Sleep(250 * time.Millisecond)
	ds, err := eng2.GetDesiredState("node-hydrate")
	if err != nil {
		t.Fatalf("GetDesiredState after expiry: %v", err)
	}
	if ds.ProxyRoutes[0].Chaos.GetEnabled() {
		t.Fatalf("expected hydrated chaos TTL to auto-revert after expiry")
	}
}
