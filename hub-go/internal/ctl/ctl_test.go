package ctl

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/grpcapi"
	"github.com/aegis-net/aegis-hub/internal/httpapi"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/aegis-net/aegis-hub/internal/store"
	"google.golang.org/grpc"
)

func TestParseByteSizeAndTargets(t *testing.T) {
	cases := []struct {
		in   string
		want uint64
	}{
		{"0", 0},
		{"1024", 1024},
		{"64K", 64 * 1024},
		{"128M", 128 * 1024 * 1024},
		{"128MiB", 128 * 1024 * 1024},
		{"2G", 2 * 1024 * 1024 * 1024},
	}
	for _, tc := range cases {
		got, err := parseByteSize(tc.in)
		if err != nil {
			t.Fatalf("parseByteSize(%q) failed: %v", tc.in, err)
		}
		if got != tc.want {
			t.Fatalf("parseByteSize(%q) = %d, want %d", tc.in, got, tc.want)
		}
	}

	if got := normalizeGRPCTarget("/tmp/aegis.sock"); got != "unix:///tmp/aegis.sock" {
		t.Fatalf("normalizeGRPCTarget(/tmp/aegis.sock) = %q", got)
	}
	if got := normalizeGRPCTarget("unix:///run/aegis.sock"); got != "unix:///run/aegis.sock" {
		t.Fatalf("normalizeGRPCTarget(unix://...) = %q", got)
	}
	if got := normalizeGRPCTarget("127.0.0.1:9090"); got != "127.0.0.1:9090" {
		t.Fatalf("normalizeGRPCTarget(host:port) = %q", got)
	}
}

func runCLICmd(ctx context.Context, args ...string) (string, error) {
	var stdout, stderr bytes.Buffer
	root := NewRootCmd()
	root.SetOut(&stdout)
	root.SetErr(&stderr)
	root.SetArgs(args)
	err := root.ExecuteContext(ctx)
	return stdout.String(), err
}

func TestCLIAllSubcommands(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	st, err := store.Open(ctx, store.Config{InMemory: true, Logger: logger})
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer st.Close()

	brk := broker.NewBroker()
	rec, err := reconciler.NewEngine(st, logger)
	if err != nil {
		t.Fatalf("reconciler.NewEngine: %v", err)
	}
	defer rec.Stop()

	grpcSrv := grpc.NewServer()
	aegisv1.RegisterTelemetryServiceServer(grpcSrv, grpcapi.NewTelemetryServer(brk, st, rec, logger))
	aegisv1.RegisterControlServiceServer(grpcSrv, grpcapi.NewControlServer(rec, logger))
	aegisv1.RegisterOperatorServiceServer(grpcSrv, grpcapi.NewOperatorServer(rec))

	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer lis.Close()
	go func() { _ = grpcSrv.Serve(lis) }()
	defer grpcSrv.Stop()

	httpSrv := httptest.NewServer(httpapi.NewServer(brk, st, rec, logger).Handler())
	defer httpSrv.Close()

	// Seed a connected node & telemetry frame.
	_, unreg, err := rec.RegisterAgent("node-test", "host-test", &aegisv1.AgentHello{
		KernelVersion: "7.3.6-arch1-1",
	})
	if err != nil {
		t.Fatalf("RegisterAgent: %v", err)
	}
	defer unreg()

	brk.Publish(&aegisv1.TelemetryFrame{
		NodeId:   "node-test",
		Hostname: "host-test",
		Seq:      1,
		Host: &aegisv1.HostMetrics{
			CpuUsagePercent:   12.5,
			MemTotalBytes:     8 << 30,
			MemAvailableBytes: 6 << 30,
		},
		Processes: []*aegisv1.ProcessMetrics{
			{Pid: 42, Comm: "aegisd", CpuPercent: 1.5, RssBytes: 7 << 20, NumThreads: 4},
		},
		AgentHealth: &aegisv1.AgentHealth{RssBytes: 7 << 20},
	})

	hubAddr := lis.Addr().String()

	// 1. nodes ls (json & table)
	out, err := runCLICmd(ctx, "--hub", hubAddr, "--output", "json", "nodes", "ls")
	if err != nil {
		t.Fatalf("nodes ls json failed: %v", err)
	}
	if !strings.Contains(out, "node-test") {
		t.Fatalf("unexpected nodes ls output: %s", out)
	}

	// 2. chaos set, ls, clear
	out, err = runCLICmd(ctx, "--hub", hubAddr, "chaos", "set",
		"--node", "node-test",
		"--route", "r1",
		"--listen", "127.0.0.1:18080",
		"--upstream", "127.0.0.1:8080",
		"--delay", "200ms",
		"--http-status", "503",
		"--ttl", "30s",
	)
	if err != nil {
		t.Fatalf("chaos set failed: %v", err)
	}
	if !strings.Contains(out, "r1") {
		t.Fatalf("unexpected chaos set output: %s", out)
	}

	out, err = runCLICmd(ctx, "--hub", hubAddr, "chaos", "ls", "--node", "node-test")
	if err != nil {
		t.Fatalf("chaos ls failed: %v", err)
	}
	if !strings.Contains(out, "delay=200ms") {
		t.Fatalf("expected delay summary in chaos ls: %s", out)
	}

	_, err = runCLICmd(ctx, "--hub", hubAddr, "chaos", "clear", "--node", "node-test", "--route", "r1")
	if err != nil {
		t.Fatalf("chaos clear failed: %v", err)
	}

	// 3. sandbox create, ls, stop, rm
	_, err = runCLICmd(ctx, "--hub", hubAddr, "--http-hub", httpSrv.URL,
		"sandbox", "create", "--node", "node-test", "--id", "sbx-1",
		"--mem", "128M", "--cpu", "50000", "--isolate-pid", "--", "/bin/sleep", "30",
	)
	if err != nil {
		t.Fatalf("sandbox create failed: %v", err)
	}

	out, err = runCLICmd(ctx, "--hub", hubAddr, "--http-hub", httpSrv.URL, "--output", "json",
		"sandbox", "ls", "--node", "node-test")
	if err != nil {
		t.Fatalf("sandbox ls failed: %v", err)
	}
	var sbxList struct {
		Sandboxes []map[string]any `json:"sandboxes"`
	}
	if err := json.Unmarshal([]byte(out), &sbxList); err != nil || len(sbxList.Sandboxes) != 1 {
		t.Fatalf("unexpected sandbox ls json: err=%v out=%s", err, out)
	}

	_, err = runCLICmd(ctx, "--hub", hubAddr, "--http-hub", httpSrv.URL,
		"sandbox", "stop", "--node", "node-test", "sbx-1")
	if err != nil {
		t.Fatalf("sandbox stop failed: %v", err)
	}

	_, err = runCLICmd(ctx, "--hub", hubAddr, "sandbox", "rm", "--node", "node-test", "sbx-1")
	if err != nil {
		t.Fatalf("sandbox rm failed: %v", err)
	}

	// 4. top --count 1
	out, err = runCLICmd(ctx, "--hub", hubAddr, "--http-hub", httpSrv.URL,
		"top", "node-test", "--count", "1")
	if err != nil {
		t.Fatalf("top failed: %v", err)
	}
	if !strings.Contains(out, "aegisd") || !strings.Contains(out, "node-test") {
		t.Fatalf("unexpected top output: %s", out)
	}
	_ = http.StatusOK
}

func TestCLIBearerTokenAuth(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	const secret = "cli-secret-token"
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	brk := broker.NewBroker()
	rec, err := reconciler.NewEngine(nil, logger)
	if err != nil {
		t.Fatalf("reconciler.NewEngine: %v", err)
	}
	defer rec.Stop()

	grpcSrv := grpc.NewServer(grpcapi.ServerOptions(secret)...)
	aegisv1.RegisterTelemetryServiceServer(grpcSrv, grpcapi.NewTelemetryServer(brk, nil, rec, logger))
	aegisv1.RegisterControlServiceServer(grpcSrv, grpcapi.NewControlServer(rec, logger))
	aegisv1.RegisterOperatorServiceServer(grpcSrv, grpcapi.NewOperatorServer(rec))

	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer lis.Close()
	go func() { _ = grpcSrv.Serve(lis) }()
	defer grpcSrv.Stop()

	httpSrv := httptest.NewServer(httpapi.NewServerWithConfig(brk, nil, rec, logger, httpapi.ServerConfig{AuthToken: secret}).Handler())
	defer httpSrv.Close()

	_, unreg, err := rec.RegisterAgent("node-auth", "host-auth", &aegisv1.AgentHello{})
	if err != nil {
		t.Fatalf("RegisterAgent: %v", err)
	}
	defer unreg()
	brk.Publish(&aegisv1.TelemetryFrame{NodeId: "node-auth", Hostname: "host-auth", Seq: 9})

	hubAddr := lis.Addr().String()

	if _, err := runCLICmd(ctx, "--hub", hubAddr, "nodes", "ls"); err == nil {
		t.Fatal("expected nodes ls without --token to fail")
	}

	out, err := runCLICmd(ctx, "--hub", hubAddr, "--token", secret, "nodes", "ls")
	if err != nil || !strings.Contains(out, "node-auth") {
		t.Fatalf("nodes ls with --token failed: out=%q err=%v", out, err)
	}

	out, err = runCLICmd(ctx, "--hub", hubAddr, "--http-hub", httpSrv.URL, "--token", secret, "top", "node-auth", "--count", "1")
	if err != nil || !strings.Contains(out, "node-auth") {
		t.Fatalf("top with --token failed: out=%q err=%v", out, err)
	}
}
