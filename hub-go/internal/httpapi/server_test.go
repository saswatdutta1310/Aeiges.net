package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/aegis-net/aegis-hub/internal/store"
	"github.com/coder/websocket"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func TestHTTPAPIAndWebSocketBinaryAndJSON(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	st, err := store.Open(ctx, store.Config{InMemory: true})
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	brk := broker.NewBroker()
	rec, err := reconciler.NewEngine(st, nil)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	defer rec.Stop()

	srv := NewServer(brk, st, rec, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	frame := &aegisv1.TelemetryFrame{
		NodeId:      "node-1",
		Hostname:    "arch-host",
		Seq:         7,
		TimestampNs: 1_700_000_000_000_000_000,
		Host: &aegisv1.HostMetrics{
			CpuUsagePercent:   42.5,
			MemTotalBytes:     1024,
			MemAvailableBytes: 512,
			LoadAvg_1M:        1.25,
		},
		ProxyStats: []*aegisv1.ProxyRouteStats{
			{RouteId: "edge", TotalRequests: 10, FaultsInjected: 2},
		},
	}
	brk.Publish(frame)
	rec.UpdateFromTelemetry(frame)
	_ = st.SaveMetric("node-1", frame)

	// 1. /healthz
	resp, err := http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/healthz status = %d, want 200", resp.StatusCode)
	}

	// 2. /metrics Prometheus exposition
	mResp, err := http.Get(ts.URL + "/metrics")
	if err != nil {
		t.Fatalf("GET /metrics: %v", err)
	}
	mBody, _ := io.ReadAll(mResp.Body)
	mResp.Body.Close()
	if mResp.StatusCode != http.StatusOK || !strings.Contains(string(mBody), "aegis_node_cpu_usage_percent{node_id=\"node-1\",hostname=\"arch-host\"} 42.5000") {
		t.Fatalf("unexpected /metrics output:\n%s", string(mBody))
	}

	// 3. REST upsert route with chaos TTL
	routeBody := `{"route":{"route_id":"edge","listen_addr":":8000","upstream_addr":":9000","enabled":true,"chaos":{"enabled":true,"latency":{"probability":1,"delay_ms":100}}},"ttl_ms":2000}`
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/nodes/node-1/routes", bytes.NewBufferString(routeBody))
	req.Header.Set("Content-Type", "application/json")
	rResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PUT route: %v", err)
	}
	var putOut struct {
		ExpiresAtNs uint64 `json:"expires_at_ns"`
	}
	_ = json.NewDecoder(rResp.Body).Decode(&putOut)
	rResp.Body.Close()
	if rResp.StatusCode != http.StatusOK || putOut.ExpiresAtNs == 0 {
		t.Fatalf("PUT route failed: status=%d expires=%d", rResp.StatusCode, putOut.ExpiresAtNs)
	}

	// 4. WebSocket binary Protobuf default
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
	wsConn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial binary: %v", err)
	}
	msgType, data, err := wsConn.Read(ctx)
	wsConn.Close(websocket.StatusNormalClosure, "done")
	if err != nil || msgType != websocket.MessageBinary {
		t.Fatalf("ws binary read: type=%v err=%v", msgType, err)
	}
	var decoded aegisv1.TelemetryFrame
	if err := proto.Unmarshal(data, &decoded); err != nil || decoded.Seq != 7 {
		t.Fatalf("proto unmarshal ws frame: seq=%d err=%v", decoded.Seq, err)
	}

	// 5. WebSocket JSON fallback (?format=json)
	wsJSONConn, _, err := websocket.Dial(ctx, wsURL+"?format=json&node=node-1", nil)
	if err != nil {
		t.Fatalf("ws dial json: %v", err)
	}
	msgType, jData, err := wsJSONConn.Read(ctx)
	wsJSONConn.Close(websocket.StatusNormalClosure, "done")
	if err != nil || msgType != websocket.MessageText {
		t.Fatalf("ws json read: type=%v err=%v", msgType, err)
	}
	var decodedJSON aegisv1.TelemetryFrame
	if err := protojson.Unmarshal(jData, &decodedJSON); err != nil || decodedJSON.NodeId != "node-1" {
		t.Fatalf("protojson unmarshal ws frame: node=%s err=%v", decodedJSON.NodeId, err)
	}

	// 6. Query metrics endpoint
	qResp, err := http.Get(ts.URL + "/api/v1/nodes/node-1/metrics?limit=5")
	if err != nil {
		t.Fatalf("GET metrics: %v", err)
	}
	var qOut struct {
		Metrics []json.RawMessage `json:"metrics"`
	}
	_ = json.NewDecoder(qResp.Body).Decode(&qOut)
	qResp.Body.Close()
	if qResp.StatusCode != http.StatusOK || len(qOut.Metrics) != 1 {
		t.Fatalf("query metrics: status=%d count=%d", qResp.StatusCode, len(qOut.Metrics))
	}

	_ = time.Millisecond
}
