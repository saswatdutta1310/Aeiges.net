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

func newAuthTestServer(t *testing.T, token string) *httptest.Server {
	t.Helper()
	brk := broker.NewBroker()
	rec, err := reconciler.NewEngine(nil, nil)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	t.Cleanup(rec.Stop)
	srv := NewServerWithConfig(brk, nil, rec, nil, ServerConfig{AuthToken: token})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts
}

func TestHTTPAndWebSocketBearerAuth(t *testing.T) {
	const secret = "s3cr3t-token"

	t.Run("auth enabled HTTP routes", func(t *testing.T) {
		ts := newAuthTestServer(t, secret)

		cases := []struct {
			name       string
			path       string
			authHeader string
			wantCode   int
		}{
			{name: "healthz stays open without token", path: "/healthz", wantCode: http.StatusOK},
			{name: "api no token -> 401", path: "/api/v1/nodes", wantCode: http.StatusUnauthorized},
			{name: "api wrong token -> 401", path: "/api/v1/nodes", authHeader: "Bearer wrong", wantCode: http.StatusUnauthorized},
			{name: "api non-bearer scheme -> 401", path: "/api/v1/nodes", authHeader: "Basic " + secret, wantCode: http.StatusUnauthorized},
			{name: "api right token -> 200", path: "/api/v1/nodes", authHeader: "Bearer " + secret, wantCode: http.StatusOK},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				req, _ := http.NewRequest(http.MethodGet, ts.URL+tc.path, nil)
				if tc.authHeader != "" {
					req.Header.Set("Authorization", tc.authHeader)
				}
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("request failed: %v", err)
				}
				resp.Body.Close()
				if resp.StatusCode != tc.wantCode {
					t.Fatalf("status = %d, want %d", resp.StatusCode, tc.wantCode)
				}
			})
		}
	})

	t.Run("auth enabled WebSocket header and query param", func(t *testing.T) {
		ts := newAuthTestServer(t, secret)
		wsBase := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"

		// No token -> 401
		_, resp, err := websocket.Dial(context.Background(), wsBase, nil)
		if err == nil {
			t.Fatal("expected ws dial without token to fail")
		}
		if resp == nil || resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("ws no-token status = %v, want 401", resp)
		}

		// Wrong query token -> 401
		_, resp, err = websocket.Dial(context.Background(), wsBase+"?token=wrong", nil)
		if err == nil {
			t.Fatal("expected ws dial with wrong query token to fail")
		}
		if resp == nil || resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("ws wrong-token status = %v, want 401", resp)
		}

		// Right query token -> connected
		conn, _, err := websocket.Dial(context.Background(), wsBase+"?token="+secret, nil)
		if err != nil {
			t.Fatalf("ws dial with query token failed: %v", err)
		}
		conn.Close(websocket.StatusNormalClosure, "ok")

		// Right Authorization header -> connected
		conn2, _, err := websocket.Dial(context.Background(), wsBase, &websocket.DialOptions{
			HTTPHeader: http.Header{"Authorization": []string{"Bearer " + secret}},
		})
		if err != nil {
			t.Fatalf("ws dial with bearer header failed: %v", err)
		}
		conn2.Close(websocket.StatusNormalClosure, "ok")
	})

	t.Run("auth disabled allows unauthenticated access", func(t *testing.T) {
		ts := newAuthTestServer(t, "")
		resp, err := http.Get(ts.URL + "/api/v1/nodes")
		if err != nil {
			t.Fatalf("GET /api/v1/nodes: %v", err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}

		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
		conn, _, err := websocket.Dial(context.Background(), wsURL, nil)
		if err != nil {
			t.Fatalf("ws dial with auth disabled failed: %v", err)
		}
		conn.Close(websocket.StatusNormalClosure, "ok")
	})
}
