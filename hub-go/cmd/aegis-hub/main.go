package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/grpcapi"
	"github.com/aegis-net/aegis-hub/internal/httpapi"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/aegis-net/aegis-hub/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/reflection"
)

func main() {
	var (
		grpcAddr       = flag.String("grpc-addr", envOrDefault("AEGIS_GRPC_ADDR", "127.0.0.1:9090"), "gRPC TCP listen address")
		udsPath        = flag.String("uds-path", envOrDefault("AEGIS_UDS_PATH", ""), "optional gRPC Unix domain socket path")
		httpAddr       = flag.String("http-addr", envOrDefault("AEGIS_HTTP_ADDR", "127.0.0.1:8080"), "HTTP/WS/Prometheus listen address")
		dataDir        = flag.String("data-dir", envOrDefault("AEGIS_DATA_DIR", "./data/aegis-hub"), "BadgerDB storage directory")
		inMemory       = flag.Bool("in-memory", false, "run BadgerDB purely in memory (ephemeral)")
		metricsTTL     = flag.Duration("metrics-ttl", 24*time.Hour, "BadgerDB TTL for 1s metric rollups")
		flowsTTL       = flag.Duration("flows-ttl", 6*time.Hour, "BadgerDB TTL for proxy flow events")
		gcInterval     = flag.Duration("gc-interval", 5*time.Minute, "BadgerDB RunValueLogGC(0.5) interval")
		authToken      = flag.String("auth-token", envOrDefault("AEGIS_AUTH_TOKEN", ""), "optional bearer token required for HTTP/WS and gRPC")
		allowedOrigins = flag.String("allowed-origins", envOrDefault("AEGIS_ALLOWED_ORIGINS", ""), "comma-separated additional allowed WebSocket origins")
	)
	flag.Parse()

	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := run(ctx, logger, config{
		grpcAddr:       *grpcAddr,
		udsPath:        *udsPath,
		httpAddr:       *httpAddr,
		dataDir:        *dataDir,
		inMemory:       *inMemory,
		metricsTTL:     *metricsTTL,
		flowsTTL:       *flowsTTL,
		gcInterval:     *gcInterval,
		authToken:      *authToken,
		allowedOrigins: splitCSV(*allowedOrigins),
	}); err != nil {
		logger.Error("aegis-hub exited with error", "err", err)
		os.Exit(1)
	}
}

type config struct {
	grpcAddr       string
	udsPath        string
	httpAddr       string
	dataDir        string
	inMemory       bool
	metricsTTL     time.Duration
	flowsTTL       time.Duration
	gcInterval     time.Duration
	authToken      string
	allowedOrigins []string
}

func run(ctx context.Context, logger *slog.Logger, cfg config) error {
	if !cfg.inMemory && cfg.dataDir != "" {
		if err := os.MkdirAll(cfg.dataDir, 0o750); err != nil {
			return fmt.Errorf("create data dir: %w", err)
		}
	}

	st, err := store.Open(ctx, store.Config{
		Dir:        cfg.dataDir,
		InMemory:   cfg.inMemory,
		MetricsTTL: cfg.metricsTTL,
		FlowsTTL:   cfg.flowsTTL,
		GCInterval: cfg.gcInterval,
		Logger:     logger,
	})
	if err != nil {
		return fmt.Errorf("open store: %w", err)
	}
	defer func() {
		if err := st.Close(); err != nil {
			logger.Warn("error closing store", "err", err)
		}
	}()

	brk := broker.NewBroker()
	rec, err := reconciler.NewEngine(st, logger)
	if err != nil {
		return fmt.Errorf("init reconciler: %w", err)
	}
	defer rec.Stop()

	grpcSrv := grpc.NewServer(grpcapi.ServerOptions(cfg.authToken)...)
	aegisv1.RegisterTelemetryServiceServer(grpcSrv, grpcapi.NewTelemetryServer(brk, st, rec, logger))
	aegisv1.RegisterControlServiceServer(grpcSrv, grpcapi.NewControlServer(rec, logger))
	aegisv1.RegisterOperatorServiceServer(grpcSrv, grpcapi.NewOperatorServer(rec))
	reflection.Register(grpcSrv)

	tcpLis, err := net.Listen("tcp", cfg.grpcAddr)
	if err != nil {
		return fmt.Errorf("listen grpc tcp %s: %w", cfg.grpcAddr, err)
	}

	errCh := make(chan error, 3)
	go func() {
		logger.Info("gRPC server listening", "addr", cfg.grpcAddr)
		if err := grpcSrv.Serve(tcpLis); err != nil {
			errCh <- fmt.Errorf("grpc tcp serve: %w", err)
		}
	}()

	httpAPI := httpapi.NewServerWithConfig(brk, st, rec, logger, httpapi.ServerConfig{
		AuthToken:      cfg.authToken,
		AllowedOrigins: cfg.allowedOrigins,
	})
	httpSrv := &http.Server{
		Addr:              cfg.httpAddr,
		Handler:           httpAPI.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	stopServers := func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := httpSrv.Shutdown(shutdownCtx); err != nil {
			logger.Warn("http shutdown error", "err", err)
		}

		stopped := make(chan struct{})
		go func() {
			grpcSrv.GracefulStop()
			close(stopped)
		}()
		select {
		case <-stopped:
		case <-time.After(5 * time.Second):
			grpcSrv.Stop()
		}
	}

	if cfg.udsPath != "" {
		if err := os.MkdirAll(filepath.Dir(cfg.udsPath), 0o750); err != nil {
			grpcSrv.Stop()
			return fmt.Errorf("create uds dir: %w", err)
		}
		_ = os.Remove(cfg.udsPath)
		udsLis, err := net.Listen("unix", cfg.udsPath)
		if err != nil {
			grpcSrv.Stop()
			return fmt.Errorf("listen grpc uds %s: %w", cfg.udsPath, err)
		}
		defer os.Remove(cfg.udsPath)
		go func() {
			logger.Info("gRPC UDS server listening", "path", cfg.udsPath)
			if err := grpcSrv.Serve(udsLis); err != nil {
				errCh <- fmt.Errorf("grpc uds serve: %w", err)
			}
		}()
	}

	go func() {
		logger.Info("HTTP/WS/Prometheus server listening", "addr", cfg.httpAddr)
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- fmt.Errorf("http serve: %w", err)
		}
	}()

	var runErr error
	select {
	case <-ctx.Done():
		logger.Info("shutting down aegis-hub gracefully")
	case err := <-errCh:
		runErr = err
	}

	stopServers()
	return runErr
}

func splitCSV(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
