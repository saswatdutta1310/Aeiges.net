package reconciler

import (
	"errors"
	"fmt"
	"math"
	"testing"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
)

func validBaseRoute(routeID string) *aegisv1.ProxyRouteConfig {
	return &aegisv1.ProxyRouteConfig{
		RouteId:      routeID,
		ListenAddr:   "127.0.0.1:8081",
		UpstreamAddr: "127.0.0.1:9001",
		Protocol:     aegisv1.ProxyProtocol_PROXY_PROTOCOL_HTTP,
		Enabled:      true,
	}
}

func TestUpsertProxyRouteValidation(t *testing.T) {
	tests := []struct {
		name    string
		route   *aegisv1.ProxyRouteConfig
		ttl     time.Duration
		wantErr bool
	}{
		{
			name: "valid baseline route",
			route: &aegisv1.ProxyRouteConfig{
				RouteId:      "r-ok",
				ListenAddr:   ":8080",
				UpstreamAddr: "upstream:9090",
				Enabled:      true,
				Chaos: &aegisv1.ChaosPolicy{
					Enabled:   true,
					Latency:   &aegisv1.LatencyFault{Probability: 1.0, DelayMs: MaxChaosDelayMs, JitterMs: MaxChaosJitterMs},
					Drop:      &aegisv1.DropFault{Probability: 0.0},
					HttpFault: &aegisv1.HttpFault{Probability: 0.5, StatusCode: 503},
				},
			},
			ttl:     MaxChaosTTL,
			wantErr: false,
		},
		{
			name:    "valid ipv6 address",
			route:   &aegisv1.ProxyRouteConfig{RouteId: "r-v6", ListenAddr: "[::1]:8080", UpstreamAddr: "[::1]:9090"},
			wantErr: false,
		},
		{
			name: "latency probability below zero",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, Latency: &aegisv1.LatencyFault{Probability: -0.01, DelayMs: 10}}
				return r
			}(),
			wantErr: true,
		},
		{
			name: "latency probability above one",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, Latency: &aegisv1.LatencyFault{Probability: 1.01, DelayMs: 10}}
				return r
			}(),
			wantErr: true,
		},
		{
			name: "latency probability NaN",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, Latency: &aegisv1.LatencyFault{Probability: math.NaN(), DelayMs: 10}}
				return r
			}(),
			wantErr: true,
		},
		{
			name: "drop probability outside range",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, Drop: &aegisv1.DropFault{Probability: 1.5}}
				return r
			}(),
			wantErr: true,
		},
		{
			name: "http probability negative",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, HttpFault: &aegisv1.HttpFault{Probability: -0.5, StatusCode: 500}}
				return r
			}(),
			wantErr: true,
		},
		{
			name: "delay exceeds 60s max",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, Latency: &aegisv1.LatencyFault{Probability: 1, DelayMs: MaxChaosDelayMs + 1}}
				return r
			}(),
			wantErr: true,
		},
		{
			name: "jitter exceeds 60s max",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, Latency: &aegisv1.LatencyFault{Probability: 1, JitterMs: MaxChaosJitterMs + 1}}
				return r
			}(),
			wantErr: true,
		},
		{
			name: "http status code below 100",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, HttpFault: &aegisv1.HttpFault{Probability: 1, StatusCode: 99}}
				return r
			}(),
			wantErr: true,
		},
		{
			name: "http status code above 599",
			route: func() *aegisv1.ProxyRouteConfig {
				r := validBaseRoute("r1")
				r.Chaos = &aegisv1.ChaosPolicy{Enabled: true, HttpFault: &aegisv1.HttpFault{Probability: 1, StatusCode: 600}}
				return r
			}(),
			wantErr: true,
		},
		{
			name:    "empty listen addr",
			route:   &aegisv1.ProxyRouteConfig{RouteId: "r1", ListenAddr: "", UpstreamAddr: ":9000"},
			wantErr: true,
		},
		{
			name:    "malformed listen addr missing port",
			route:   &aegisv1.ProxyRouteConfig{RouteId: "r1", ListenAddr: "127.0.0.1", UpstreamAddr: ":9000"},
			wantErr: true,
		},
		{
			name:    "empty upstream addr",
			route:   &aegisv1.ProxyRouteConfig{RouteId: "r1", ListenAddr: ":8000", UpstreamAddr: "   "},
			wantErr: true,
		},
		{
			name:    "malformed upstream addr url scheme",
			route:   &aegisv1.ProxyRouteConfig{RouteId: "r1", ListenAddr: ":8000", UpstreamAddr: "http://127.0.0.1:9000"},
			wantErr: true,
		},
		{
			name:    "malformed upstream port zero",
			route:   &aegisv1.ProxyRouteConfig{RouteId: "r1", ListenAddr: ":8000", UpstreamAddr: "127.0.0.1:0"},
			wantErr: true,
		},
		{
			name:    "malformed upstream port out of range",
			route:   &aegisv1.ProxyRouteConfig{RouteId: "r1", ListenAddr: ":8000", UpstreamAddr: "127.0.0.1:70000"},
			wantErr: true,
		},
		{
			name:    "negative chaos ttl",
			route:   validBaseRoute("r1"),
			ttl:     -1 * time.Second,
			wantErr: true,
		},
		{
			name:    "chaos ttl exceeds 24h",
			route:   validBaseRoute("r1"),
			ttl:     24*time.Hour + time.Millisecond,
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			eng, err := NewEngine(nil, nil)
			if err != nil {
				t.Fatalf("NewEngine: %v", err)
			}
			defer eng.Stop()

			_, _, err = eng.UpsertProxyRoute("node-1", tc.route, tc.ttl)
			if tc.wantErr {
				if !errors.Is(err, ErrInvalidArgument) {
					t.Fatalf("expected ErrInvalidArgument, got %v", err)
				}
			} else if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

func TestUpsertProxyRouteMaxRoutesPerNode(t *testing.T) {
	eng, err := NewEngine(nil, nil)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer eng.Stop()

	for i := 0; i < MaxRoutesPerNode; i++ {
		r := validBaseRoute(fmt.Sprintf("route-%03d", i))
		if _, _, err := eng.UpsertProxyRoute("node-1", r, 0); err != nil {
			t.Fatalf("insert route %d: %v", i, err)
		}
	}

	// Updating an existing route at capacity must still succeed.
	if _, _, err := eng.UpsertProxyRoute("node-1", validBaseRoute("route-000"), 0); err != nil {
		t.Fatalf("update existing route at cap: %v", err)
	}

	// Adding one more distinct route must fail with ErrInvalidArgument.
	_, _, err = eng.UpsertProxyRoute("node-1", validBaseRoute("route-overflow"), 0)
	if !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("expected ErrInvalidArgument when exceeding MaxRoutesPerNode, got %v", err)
	}
}
