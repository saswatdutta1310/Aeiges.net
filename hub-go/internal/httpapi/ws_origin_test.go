package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/coder/websocket"
)

func TestWebSocketOriginCheck(t *testing.T) {
	newWSServer := func(t *testing.T, allowed []string) *httptest.Server {
		t.Helper()
		brk := broker.NewBroker()
		rec, err := reconciler.NewEngine(nil, nil)
		if err != nil {
			t.Fatalf("NewEngine: %v", err)
		}
		t.Cleanup(rec.Stop)
		srv := NewServerWithConfig(brk, nil, rec, nil, ServerConfig{
			AllowedOrigins: allowed,
		})
		ts := httptest.NewServer(srv.Handler())
		t.Cleanup(ts.Close)
		return ts
	}

	dialWithOrigin := func(t *testing.T, ts *httptest.Server, origin string, wantAllow bool) {
		t.Helper()
		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
		var opts *websocket.DialOptions
		if origin != "" {
			opts = &websocket.DialOptions{
				HTTPHeader: http.Header{"Origin": []string{origin}},
			}
		}
		conn, resp, err := websocket.Dial(context.Background(), wsURL, opts)
		if wantAllow {
			if err != nil {
				t.Fatalf("origin %q: expected allow, got err=%v", origin, err)
			}
			conn.Close(websocket.StatusNormalClosure, "ok")
			return
		}
		if err == nil {
			conn.Close(websocket.StatusNormalClosure, "unexpected")
			t.Fatalf("origin %q: expected rejection, but connection succeeded", origin)
		}
		if resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Fatalf("origin %q: status=%v, want 403", origin, resp)
		}
	}

	t.Run("default allows same-host and localhost only", func(t *testing.T) {
		ts := newWSServer(t, nil)
		dialWithOrigin(t, ts, "", true)
		dialWithOrigin(t, ts, ts.URL, true)
		dialWithOrigin(t, ts, "http://localhost:5173", true)
		dialWithOrigin(t, ts, "http://127.0.0.1:5173", true)
		dialWithOrigin(t, ts, "http://[::1]:5173", true)
		dialWithOrigin(t, ts, "https://evil.example.com", false)
		dialWithOrigin(t, ts, "http://localhost.evil.com:5173", false)
	})

	t.Run("allowed-origins extends defaults", func(t *testing.T) {
		ts := newWSServer(t, []string{"https://console.example.com", "http://10.0.0.5:5173"})
		dialWithOrigin(t, ts, "http://localhost:5173", true)
		dialWithOrigin(t, ts, "https://console.example.com", true)
		dialWithOrigin(t, ts, "http://10.0.0.5:5173", true)
		dialWithOrigin(t, ts, "http://console.example.com", false)
		dialWithOrigin(t, ts, "https://other.example.com", false)
	})
}
