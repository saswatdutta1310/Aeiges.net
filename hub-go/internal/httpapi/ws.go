package httpapi

import (
	"context"
	"net/http"
	"strings"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/coder/websocket"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

const wsWriteTimeout = 5 * time.Second

var defaultWSOriginPatterns = []string{
	"localhost",
	"localhost:*",
	"127.0.0.1",
	"127.0.0.1:*",
	`\[::1\]`,
	`\[::1\]:*`,
}

func buildAllowedOrigins(extra []string) []string {
	patterns := make([]string, 0, len(defaultWSOriginPatterns)+len(extra))
	patterns = append(patterns, defaultWSOriginPatterns...)
	for _, raw := range extra {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed != "" {
			patterns = append(patterns, trimmed)
		}
	}
	return patterns
}

// handleWS upgrades HTTP connections to WebSocket and streams live TelemetryFrame
// snapshots in binary Protobuf (default) or JSON (?format=json).
func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: s.allowedOrigins,
	})
	if err != nil {
		s.logger.Debug("websocket accept failed", "err", err)
		return
	}
	defer conn.CloseNow()

	useJSON := r.URL.Query().Get("format") == "json"
	nodeFilter := r.URL.Query().Get("node")

	ctx := conn.CloseRead(r.Context())

	sub, unsub := s.broker.Subscribe(nodeFilter)
	defer unsub()

	// Send initial hot-path snapshot(s) immediately upon connection.
	if nodeFilter != "" {
		if snap := s.broker.LatestSnapshot(nodeFilter); snap != nil {
			if err := writeWSFrame(ctx, conn, snap, useJSON); err != nil {
				return
			}
		}
	} else {
		for _, snap := range s.broker.AllSnapshots() {
			if err := writeWSFrame(ctx, conn, snap, useJSON); err != nil {
				return
			}
		}
	}

	for {
		select {
		case <-ctx.Done():
			return
		case frame, ok := <-sub.C():
			if !ok {
				return
			}
			if err := writeWSFrame(ctx, conn, frame, useJSON); err != nil {
				return
			}
		}
	}
}

func writeWSFrame(parent context.Context, conn *websocket.Conn, frame *aegisv1.TelemetryFrame, useJSON bool) error {
	ctx, cancel := context.WithTimeout(parent, wsWriteTimeout)
	defer cancel()

	var (
		msgType websocket.MessageType
		payload []byte
		err     error
	)
	if useJSON {
		msgType = websocket.MessageText
		payload, err = (protojson.MarshalOptions{}).Marshal(frame)
	} else {
		msgType = websocket.MessageBinary
		payload, err = proto.Marshal(frame)
	}
	if err != nil {
		return err
	}
	return conn.Write(ctx, msgType, payload)
}
