package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
)

func newValidationTestServer(t *testing.T) (*Server, *httptest.Server) {
	t.Helper()
	brk := broker.NewBroker()
	rec, err := reconciler.NewEngine(nil, nil)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	t.Cleanup(rec.Stop)
	srv := NewServer(brk, nil, rec, nil)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return srv, ts
}

func assertHTTP400JSON(t *testing.T, resp *http.Response) {
	t.Helper()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}
	var out map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("expected JSON error body: %v", err)
	}
	if out["error"] == "" {
		t.Fatalf("expected non-empty error field in JSON body: %+v", out)
	}
}

func TestChaosAndRouteValidationHTTP400(t *testing.T) {
	_, ts := newValidationTestServer(t)

	// Seed one valid route for /chaos endpoint tests.
	seedBody := `{"route":{"route_id":"edge","listen_addr":":8000","upstream_addr":":9000","enabled":true}}`
	seedReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/nodes/node-1/routes", bytes.NewBufferString(seedBody))
	seedResp, err := http.DefaultClient.Do(seedReq)
	if err != nil {
		t.Fatalf("seed route: %v", err)
	}
	seedResp.Body.Close()
	if seedResp.StatusCode != http.StatusOK {
		t.Fatalf("seed route status = %d, want 200", seedResp.StatusCode)
	}

	routeTests := []struct {
		name string
		path string
		body string
	}{
		{
			name: "latency probability > 1",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"latency":{"probability":1.2,"delay_ms":10}}}}`,
		},
		{
			name: "latency probability < 0",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"latency":{"probability":-0.1,"delay_ms":10}}}}`,
		},
		{
			name: "drop probability > 1",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"drop":{"probability":2.0}}}}`,
		},
		{
			name: "http probability < 0",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"http_fault":{"probability":-0.5,"status_code":503}}}}`,
		},
		{
			name: "negative delay_ms",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"latency":{"probability":1,"delay_ms":-5}}}}`,
		},
		{
			name: "negative jitter_ms",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"latency":{"probability":1,"jitter_ms":-1}}}}`,
		},
		{
			name: "delay_ms > 60s",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"latency":{"probability":1,"delay_ms":60001}}}}`,
		},
		{
			name: "jitter_ms > 60s",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"latency":{"probability":1,"jitter_ms":60001}}}}`,
		},
		{
			name: "http status_code < 100",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"http_fault":{"probability":1,"status_code":99}}}}`,
		},
		{
			name: "http status_code > 599",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001","chaos":{"enabled":true,"http_fault":{"probability":1,"status_code":600}}}}`,
		},
		{
			name: "empty listen_addr",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":"","upstream_addr":":9001"}}`,
		},
		{
			name: "malformed listen_addr",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":"not-a-host-port","upstream_addr":":9001"}}`,
		},
		{
			name: "empty upstream_addr",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":""}}`,
		},
		{
			name: "malformed upstream_addr",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":"http://127.0.0.1:9001"}}`,
		},
		{
			name: "ttl_ms > 24h",
			path: "/api/v1/nodes/node-1/routes",
			body: fmt.Sprintf(`{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001"},"ttl_ms":%d}`, 24*60*60*1000+1),
		},
		{
			name: "negative ttl_ms",
			path: "/api/v1/nodes/node-1/routes",
			body: `{"route":{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001"},"ttl_ms":-100}`,
		},
		{
			name: "unwrapped route query ttl_ms > 24h",
			path: fmt.Sprintf("/api/v1/nodes/node-1/routes?ttl_ms=%d", 24*60*60*1000+1),
			body: `{"route_id":"r1","listen_addr":":8001","upstream_addr":":9001"}`,
		},
	}

	for _, tc := range routeTests {
		t.Run("routes/"+tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPut, ts.URL+tc.path, bytes.NewBufferString(tc.body))
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("request failed: %v", err)
			}
			assertHTTP400JSON(t, resp)
		})
	}

	chaosTests := []struct {
		name string
		body string
	}{
		{
			name: "probability outside [0,1]",
			body: `{"route_id":"edge","chaos":{"enabled":true,"drop":{"probability":1.5}}}`,
		},
		{
			name: "negative delay_ms",
			body: `{"route_id":"edge","chaos":{"enabled":true,"latency":{"probability":1,"delay_ms":-10}}}`,
		},
		{
			name: "delay_ms > 60s",
			body: `{"route_id":"edge","chaos":{"enabled":true,"latency":{"probability":1,"delay_ms":60001}}}`,
		},
		{
			name: "invalid http status_code",
			body: `{"route_id":"edge","chaos":{"enabled":true,"http_fault":{"probability":1,"status_code":42}}}`,
		},
		{
			name: "ttl_ms > 24h",
			body: fmt.Sprintf(`{"route_id":"edge","chaos":{"enabled":true,"drop":{"probability":0.5}},"ttl_ms":%d}`, 24*60*60*1000+1),
		},
		{
			name: "negative duration_ms",
			body: `{"route_id":"edge","chaos":{"enabled":true,"drop":{"probability":0.5}},"duration_ms":-1}`,
		},
	}

	for _, tc := range chaosTests {
		t.Run("chaos/"+tc.name, func(t *testing.T) {
			resp, err := http.Post(ts.URL+"/api/v1/nodes/node-1/chaos", "application/json", bytes.NewBufferString(tc.body))
			if err != nil {
				t.Fatalf("POST chaos: %v", err)
			}
			assertHTTP400JSON(t, resp)
		})
	}
}

func TestRouteMaxRoutesPerNodeHTTP400(t *testing.T) {
	_, ts := newValidationTestServer(t)

	for i := 0; i < reconciler.MaxRoutesPerNode; i++ {
		body := fmt.Sprintf(`{"route":{"route_id":"r-%d","listen_addr":":%d","upstream_addr":":%d"}}`, i, 10000+i, 20000+i)
		resp, err := http.Post(ts.URL+"/api/v1/nodes/node-cap/routes", "application/json", bytes.NewBufferString(body))
		if err != nil {
			t.Fatalf("POST route %d: %v", i, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("route %d status = %d, want 200", i, resp.StatusCode)
		}
	}

	overflowBody := `{"route":{"route_id":"r-overflow","listen_addr":":30000","upstream_addr":":30001"}}`
	resp, err := http.Post(ts.URL+"/api/v1/nodes/node-cap/routes", "application/json", bytes.NewBufferString(overflowBody))
	if err != nil {
		t.Fatalf("POST overflow route: %v", err)
	}
	assertHTTP400JSON(t, resp)
}
