package httpapi

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/aegis-net/aegis-hub/internal/store"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// ServerConfig configures optional HTTP/WS server security settings.
type ServerConfig struct {
	AuthToken      string
	AllowedOrigins []string
}

// Server serves the HTTP REST API, WebSocket telemetry stream, Prometheus metrics, and healthz.
type Server struct {
	broker         *broker.Broker
	store          *store.Store
	reconciler     *reconciler.Engine
	logger         *slog.Logger
	authToken      string
	allowedOrigins []string
	startedAt      time.Time
	mux            *http.ServeMux
}

// NewServer constructs the HTTP/WS API server with default settings.
func NewServer(b *broker.Broker, st *store.Store, rec *reconciler.Engine, logger *slog.Logger) *Server {
	return NewServerWithConfig(b, st, rec, logger, ServerConfig{})
}

// NewServerWithConfig constructs the HTTP/WS API server with explicit security configuration.
func NewServerWithConfig(b *broker.Broker, st *store.Store, rec *reconciler.Engine, logger *slog.Logger, cfg ServerConfig) *Server {
	if logger == nil {
		logger = slog.Default()
	}
	s := &Server{
		broker:         b,
		store:          st,
		reconciler:     rec,
		logger:         logger,
		authToken:      cfg.AuthToken,
		allowedOrigins: buildAllowedOrigins(cfg.AllowedOrigins),
		startedAt:      time.Now(),
		mux:            http.NewServeMux(),
	}
	s.registerRoutes()
	return s
}

// Handler returns the root http.Handler with CORS and optional bearer-token auth middleware enabled.
func (s *Server) Handler() http.Handler {
	return withCORS(s.withAuth(s.mux))
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /healthz", s.handleHealthz)
	s.mux.HandleFunc("GET /metrics", s.handleMetrics)
	s.mux.HandleFunc("GET /ws", s.handleWS)

	s.mux.HandleFunc("GET /api/v1/nodes", s.handleListNodes)
	s.mux.HandleFunc("GET /api/v1/nodes/{nodeID}/snapshot", s.handleNodeSnapshot)
	s.mux.HandleFunc("GET /api/v1/nodes/{nodeID}/metrics", s.handleQueryMetrics)
	s.mux.HandleFunc("GET /api/v1/nodes/{nodeID}/flows", s.handleQueryFlows)
	s.mux.HandleFunc("GET /api/v1/nodes/{nodeID}/sandboxes", s.handleQuerySandboxes)
	s.mux.HandleFunc("GET /api/v1/nodes/{nodeID}/desired", s.handleGetDesiredState)

	s.mux.HandleFunc("PUT /api/v1/nodes/{nodeID}/routes", s.handleUpsertRoute)
	s.mux.HandleFunc("POST /api/v1/nodes/{nodeID}/routes", s.handleUpsertRoute)
	s.mux.HandleFunc("DELETE /api/v1/nodes/{nodeID}/routes/{routeID}", s.handleDeleteRoute)

	s.mux.HandleFunc("POST /api/v1/nodes/{nodeID}/chaos", s.handleInjectChaos)
	s.mux.HandleFunc("GET /api/v1/chaos/active", s.handleActiveChaos)

	s.mux.HandleFunc("PUT /api/v1/nodes/{nodeID}/sandboxes", s.handleUpsertSandbox)
	s.mux.HandleFunc("POST /api/v1/nodes/{nodeID}/sandboxes", s.handleUpsertSandbox)
	s.mux.HandleFunc("DELETE /api/v1/nodes/{nodeID}/sandboxes/{sandboxID}", s.handleDeleteSandbox)
	s.mux.HandleFunc("POST /api/v1/nodes/{nodeID}/sandboxes/{sandboxID}/signal", s.handleSandboxSignal)
}

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	nodes := s.reconciler.ListNodes()
	connected := 0
	for _, n := range nodes {
		if n.Connected {
			connected++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":          "ok",
		"nodes_total":     len(nodes),
		"nodes_connected": connected,
		"subscribers":     s.broker.SubscriberCount(),
		"uptime_secs":     int64(time.Since(s.startedAt).Seconds()),
	})
}

func (s *Server) handleListNodes(w http.ResponseWriter, _ *http.Request) {
	nodes := s.reconciler.ListNodes()
	rawList := make([]json.RawMessage, 0, len(nodes))
	for _, n := range nodes {
		b, err := protojson.MarshalOptions{EmitUnpopulated: true}.Marshal(n)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		rawList = append(rawList, b)
	}
	writeJSON(w, http.StatusOK, map[string]any{"nodes": rawList})
}

func (s *Server) handleNodeSnapshot(w http.ResponseWriter, r *http.Request) {
	nodeID := r.PathValue("nodeID")
	snap := s.broker.LatestSnapshot(nodeID)
	if snap == nil {
		writeError(w, http.StatusNotFound, "no telemetry snapshot for node")
		return
	}
	writeProtoJSON(w, http.StatusOK, snap)
}

func (s *Server) handleQueryMetrics(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "store disabled")
		return
	}
	nodeID := r.PathValue("nodeID")
	fromNs, toNs, limit := parseQueryRange(r)
	frames, err := s.store.QueryMetrics(nodeID, fromNs, toNs, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeProtoSliceJSON(w, "metrics", frames)
}

func (s *Server) handleQueryFlows(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "store disabled")
		return
	}
	nodeID := r.PathValue("nodeID")
	fromNs, toNs, limit := parseQueryRange(r)
	flows, err := s.store.QueryFlows(nodeID, fromNs, toNs, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeProtoSliceJSON(w, "flows", flows)
}

func (s *Server) handleQuerySandboxes(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeError(w, http.StatusServiceUnavailable, "store disabled")
		return
	}
	nodeID := r.PathValue("nodeID")
	_, _, limit := parseQueryRange(r)
	sbs, err := s.store.QuerySandboxes(nodeID, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeProtoSliceJSON(w, "sandboxes", sbs)
}

func (s *Server) handleGetDesiredState(w http.ResponseWriter, r *http.Request) {
	nodeID := r.PathValue("nodeID")
	ds, err := s.reconciler.GetDesiredState(nodeID)
	if err != nil {
		writeReconcilerError(w, err)
		return
	}
	writeProtoJSON(w, http.StatusOK, ds)
}

type upsertRoutePayload struct {
	Route      json.RawMessage `json:"route"`
	TTLMs      int64           `json:"ttl_ms"`
	DurationMs int64           `json:"duration_ms"`
}

func (s *Server) handleUpsertRoute(w http.ResponseWriter, r *http.Request) {
	nodeID := r.PathValue("nodeID")
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read request body")
		return
	}

	var probe map[string]json.RawMessage
	if err := json.Unmarshal(body, &probe); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload: "+err.Error())
		return
	}

	var route aegisv1.ProxyRouteConfig
	var ttl time.Duration

	if _, hasRoute := probe["route"]; hasRoute {
		var wrapped upsertRoutePayload
		if err := json.Unmarshal(body, &wrapped); err != nil {
			writeError(w, http.StatusBadRequest, "invalid route payload: "+err.Error())
			return
		}
		if len(wrapped.Route) == 0 || string(wrapped.Route) == "null" {
			writeError(w, http.StatusBadRequest, "route object is required")
			return
		}
		if err := protojson.Unmarshal(wrapped.Route, &route); err != nil {
			writeError(w, http.StatusBadRequest, "invalid route protojson: "+err.Error())
			return
		}
		ttl, err = parseTTLMs(wrapped.TTLMs, wrapped.DurationMs)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	} else {
		if err := (protojson.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(body, &route); err != nil {
			writeError(w, http.StatusBadRequest, "invalid route payload: "+err.Error())
			return
		}
		if rawTTL := r.URL.Query().Get("ttl_ms"); rawTTL != "" {
			ms, err := strconv.ParseInt(rawTTL, 10, 64)
			if err != nil {
				writeError(w, http.StatusBadRequest, "invalid ttl_ms query parameter")
				return
			}
			ttl, err = parseTTLMs(ms, 0)
			if err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
		}
	}

	ds, expiresAtNs, err := s.reconciler.UpsertProxyRoute(nodeID, &route, ttl)
	if err != nil {
		writeReconcilerError(w, err)
		return
	}
	dsBytes, err := protojson.MarshalOptions{EmitUnpopulated: true}.Marshal(ds)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"desired_state": json.RawMessage(dsBytes),
		"expires_at_ns": expiresAtNs,
	})
}

func (s *Server) handleDeleteRoute(w http.ResponseWriter, r *http.Request) {
	nodeID := r.PathValue("nodeID")
	routeID := r.PathValue("routeID")
	ds, err := s.reconciler.DeleteProxyRoute(nodeID, routeID)
	if err != nil {
		writeReconcilerError(w, err)
		return
	}
	writeProtoJSON(w, http.StatusOK, ds)
}

type injectChaosPayload struct {
	RouteID    string          `json:"route_id"`
	Chaos      json.RawMessage `json:"chaos"`
	DurationMs int64           `json:"duration_ms"`
	TTLMs      int64           `json:"ttl_ms"`
}

func (s *Server) handleInjectChaos(w http.ResponseWriter, r *http.Request) {
	nodeID := r.PathValue("nodeID")
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read body")
		return
	}
	var req injectChaosPayload
	if err := json.Unmarshal(body, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload: "+err.Error())
		return
	}
	if strings.TrimSpace(req.RouteID) == "" {
		writeError(w, http.StatusBadRequest, "route_id is required")
		return
	}

	ttl, err := parseTTLMs(req.TTLMs, req.DurationMs)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	var chaos aegisv1.ChaosPolicy
	if len(req.Chaos) > 0 {
		if err := protojson.Unmarshal(req.Chaos, &chaos); err != nil {
			writeError(w, http.StatusBadRequest, "invalid chaos policy: "+err.Error())
			return
		}
	}
	if err := reconciler.ValidateChaosPolicy(&chaos); err != nil {
		writeReconcilerError(w, err)
		return
	}

	ds, err := s.reconciler.GetDesiredState(nodeID)
	if err != nil {
		writeReconcilerError(w, err)
		return
	}

	var target *aegisv1.ProxyRouteConfig
	for _, rt := range ds.ProxyRoutes {
		if rt.RouteId == req.RouteID {
			target = rt
			break
		}
	}
	if target == nil {
		writeError(w, http.StatusNotFound, "route not found on node")
		return
	}
	target.Chaos = &chaos

	updated, expiresAtNs, err := s.reconciler.UpsertProxyRoute(nodeID, target, ttl)
	if err != nil {
		writeReconcilerError(w, err)
		return
	}
	dsBytes, err := protojson.MarshalOptions{EmitUnpopulated: true}.Marshal(updated)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"desired_state": json.RawMessage(dsBytes),
		"expires_at_ns": expiresAtNs,
	})
}

func (s *Server) handleActiveChaos(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"active": s.reconciler.ActiveChaosTTLs(),
	})
}

func (s *Server) handleUpsertSandbox(w http.ResponseWriter, r *http.Request) {
	nodeID := r.PathValue("nodeID")
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read body")
		return
	}
	var sb aegisv1.SandboxSpec
	if err := protojson.Unmarshal(body, &sb); err != nil {
		writeError(w, http.StatusBadRequest, "invalid sandbox spec: "+err.Error())
		return
	}
	ds, err := s.reconciler.UpsertSandbox(nodeID, &sb)
	if err != nil {
		writeReconcilerError(w, err)
		return
	}
	writeProtoJSON(w, http.StatusOK, ds)
}

func (s *Server) handleDeleteSandbox(w http.ResponseWriter, r *http.Request) {
	nodeID := r.PathValue("nodeID")
	sandboxID := r.PathValue("sandboxID")
	ds, err := s.reconciler.DeleteSandbox(nodeID, sandboxID)
	if err != nil {
		writeReconcilerError(w, err)
		return
	}
	writeProtoJSON(w, http.StatusOK, ds)
}

func (s *Server) handleSandboxSignal(w http.ResponseWriter, r *http.Request) {
	nodeID := r.PathValue("nodeID")
	sandboxID := r.PathValue("sandboxID")
	var req struct {
		Signal string `json:"signal"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json payload")
		return
	}
	sig := parseSandboxSignal(req.Signal)
	if sig == aegisv1.SandboxSignalType_SANDBOX_SIGNAL_UNSPECIFIED {
		writeError(w, http.StatusBadRequest, "invalid signal (use START, STOP, KILL, or RESTART)")
		return
	}
	if err := s.reconciler.SendSandboxSignal(nodeID, sandboxID, sig); err != nil {
		writeReconcilerError(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "dispatched"})
}

func parseSandboxSignal(raw string) aegisv1.SandboxSignalType {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "START", "SANDBOX_SIGNAL_START":
		return aegisv1.SandboxSignalType_SANDBOX_SIGNAL_START
	case "STOP", "SANDBOX_SIGNAL_STOP":
		return aegisv1.SandboxSignalType_SANDBOX_SIGNAL_STOP
	case "KILL", "SANDBOX_SIGNAL_KILL":
		return aegisv1.SandboxSignalType_SANDBOX_SIGNAL_KILL
	case "RESTART", "SANDBOX_SIGNAL_RESTART":
		return aegisv1.SandboxSignalType_SANDBOX_SIGNAL_RESTART
	default:
		return aegisv1.SandboxSignalType_SANDBOX_SIGNAL_UNSPECIFIED
	}
}

func parseQueryRange(r *http.Request) (fromNs, toNs uint64, limit int) {
	q := r.URL.Query()
	if v := q.Get("from_ns"); v != "" {
		fromNs, _ = strconv.ParseUint(v, 10, 64)
	}
	if v := q.Get("to_ns"); v != "" {
		toNs, _ = strconv.ParseUint(v, 10, 64)
	}
	limit = 100
	if v := q.Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			limit = n
		}
	}
	return fromNs, toNs, limit
}

func parseTTLMs(ttlMs, durationMs int64) (time.Duration, error) {
	if ttlMs < 0 || durationMs < 0 {
		return 0, fmt.Errorf("ttl_ms and duration_ms must be non-negative")
	}
	ms := ttlMs
	if ms == 0 {
		ms = durationMs
	}
	maxMs := int64(reconciler.MaxChaosTTL / time.Millisecond)
	if ms > maxMs {
		return 0, fmt.Errorf("chaos ttl (%dms) exceeds maximum %s", ms, reconciler.MaxChaosTTL)
	}
	return time.Duration(ms) * time.Millisecond, nil
}

func writeReconcilerError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, reconciler.ErrInvalidArgument):
		writeError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, reconciler.ErrNodeNotConnected):
		writeError(w, http.StatusConflict, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, err.Error())
	}
}

func writeProtoJSON(w http.ResponseWriter, status int, msg proto.Message) {
	b, err := protojson.MarshalOptions{EmitUnpopulated: true}.Marshal(msg)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

func writeProtoSliceJSON[T proto.Message](w http.ResponseWriter, field string, items []T) {
	raw := make([]json.RawMessage, 0, len(items))
	opts := protojson.MarshalOptions{}
	for _, item := range items {
		b, err := opts.Marshal(item)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		raw = append(raw, b)
	}
	writeJSON(w, http.StatusOK, map[string]any{field: raw})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func (s *Server) withAuth(next http.Handler) http.Handler {
	if s.authToken == "" {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		isWS := path == "/ws"
		isAPI := path == "/api/v1" || strings.HasPrefix(path, "/api/v1/")
		if !isWS && !isAPI {
			next.ServeHTTP(w, r)
			return
		}

		provided := bearerTokenFromHeader(r.Header.Get("Authorization"))
		if provided == "" && isWS {
			provided = r.URL.Query().Get("token")
		}

		if subtle.ConstantTimeCompare([]byte(provided), []byte(s.authToken)) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func bearerTokenFromHeader(header string) string {
	const prefix = "Bearer "
	if len(header) <= len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return ""
	}
	return header[len(prefix):]
}

func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
