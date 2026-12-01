package tests

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/ctl"
	"github.com/aegis-net/aegis-hub/internal/grpcapi"
	"github.com/aegis-net/aegis-hub/internal/httpapi"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/aegis-net/aegis-hub/internal/store"
	"google.golang.org/grpc"
)

func TestE2EChaosLatencyInjectionAndAutoRevert(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	// 1. Locate or build Rust aegisd binary.
	aegisdBin := resolveAegisdBinary(t, ctx)

	// 2. Start fast local HTTP upstream server.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("pong"))
	}))
	defer upstream.Close()
	upstreamAddr := stringsTrimPrefixHTTP(upstream.URL)

	// 3. Start in-process aegis-hub (Badger in-memory, Broker, Reconciler, gRPC, HTTP/WS).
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

	grpcLis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen grpc: %v", err)
	}
	defer grpcLis.Close()
	go func() { _ = grpcSrv.Serve(grpcLis) }()
	defer grpcSrv.Stop()

	httpSrv := httptest.NewServer(httpapi.NewServer(brk, st, rec, logger).Handler())
	defer httpSrv.Close()

	grpcAddr := grpcLis.Addr().String()

	// 4. Launch real Rust aegisd agent connected to our hub.
	const nodeID = "e2e-arch-node"
	agentCmd := exec.Command(aegisdBin,
		"--node-id", nodeID,
		"--hub-endpoint", "http://"+grpcAddr,
		"--interval-ms", "100",
	)
	var agentLog bytes.Buffer
	agentCmd.Stdout = &agentLog
	agentCmd.Stderr = &agentLog
	if err := agentCmd.Start(); err != nil {
		t.Fatalf("start aegisd (%s): %v", aegisdBin, err)
	}
	defer func() {
		if agentCmd.Process != nil {
			_ = agentCmd.Process.Signal(syscall.SIGTERM)
			done := make(chan error, 1)
			go func() { done <- agentCmd.Wait() }()
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				_ = agentCmd.Process.Kill()
				<-done
			}
		}
	}()

	// 5. Wait until `aegisctl nodes ls --output json` reports e2e-arch-node connected.
	waitForNodeCondition(t, ctx, grpcAddr, nodeID, 10*time.Second, func(n nodeSummaryJSON) bool {
		return n.Connected
	})

	// Reserve a free ephemeral port for the agent's chaos proxy listener.
	proxyAddr := pickFreeAddr(t)

	// 6. Configure baseline L7 HTTP route (no chaos) via aegisctl.
	runAegisctl(t, ctx,
		"--hub", grpcAddr, "--http-hub", httpSrv.URL,
		"chaos", "set",
		"--node", nodeID,
		"--route", "e2e-http",
		"--listen", proxyAddr,
		"--upstream", upstreamAddr,
		"--protocol", "http",
	)

	waitForNodeCondition(t, ctx, grpcAddr, nodeID, 5*time.Second, func(n nodeSummaryJSON) bool {
		return n.Connected && n.AppliedGeneration >= 1 && n.DesiredGeneration == 1
	})

	baselineP95 := measureHTTPP95(t, "http://"+proxyAddr+"/ping", 20)
	t.Logf("baseline HTTP p95 latency: %v", baselineP95)
	if baselineP95 >= 5*time.Millisecond {
		t.Fatalf("expected baseline p95 < 5ms, got %v (agent logs:\n%s)", baselineP95, agentLog.String())
	}

	// 7. Inject 100ms latency fault with 1500ms TTL via aegisctl.
	runAegisctl(t, ctx,
		"--hub", grpcAddr, "--http-hub", httpSrv.URL,
		"chaos", "set",
		"--node", nodeID,
		"--route", "e2e-http",
		"--listen", proxyAddr,
		"--upstream", upstreamAddr,
		"--protocol", "http",
		"--delay", "100ms",
		"--ttl", "1500ms",
	)

	waitForNodeCondition(t, ctx, grpcAddr, nodeID, 5*time.Second, func(n nodeSummaryJSON) bool {
		return n.AppliedGeneration >= 2 && n.DesiredGeneration >= 2
	})

	chaosP95 := measureHTTPP95(t, "http://"+proxyAddr+"/ping", 20)
	t.Logf("chaos (100ms delay) HTTP p95 latency: %v", chaosP95)
	if chaosP95 < 85*time.Millisecond || chaosP95 > 115*time.Millisecond {
		t.Fatalf("expected chaos p95 within 100ms ± 15ms [85ms, 115ms], got %v", chaosP95)
	}

	// 8. Wait for --ttl 1500ms to auto-revert and verify p95 returns below 10ms.
	waitForNodeCondition(t, ctx, grpcAddr, nodeID, 5*time.Second, func(n nodeSummaryJSON) bool {
		return n.AppliedGeneration >= 3 && n.DesiredGeneration >= 3
	})

	revertedP95 := measureHTTPP95(t, "http://"+proxyAddr+"/ping", 20)
	t.Logf("post-TTL reverted HTTP p95 latency: %v", revertedP95)
	if revertedP95 >= 10*time.Millisecond {
		t.Fatalf("expected auto-reverted p95 < 10ms, got %v", revertedP95)
	}
}

type nodeSummaryJSON struct {
	NodeID            string `json:"nodeId"`
	Connected         bool   `json:"connected"`
	AppliedGeneration uint64 `json:"appliedGeneration,string"`
	DesiredGeneration uint64 `json:"desiredGeneration,string"`
}

func waitForNodeCondition(
	t *testing.T,
	ctx context.Context,
	grpcAddr, nodeID string,
	timeout time.Duration,
	pred func(nodeSummaryJSON) bool,
) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		out := runAegisctl(t, ctx, "--hub", grpcAddr, "--output", "json", "nodes", "ls")
		var resp struct {
			Nodes []nodeSummaryJSON `json:"nodes"`
		}
		if err := json.Unmarshal([]byte(out), &resp); err == nil {
			for _, n := range resp.Nodes {
				if n.NodeID == nodeID && pred(n) {
					return
				}
			}
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for node %q condition after %v", nodeID, timeout)
}

func runAegisctl(t *testing.T, ctx context.Context, args ...string) string {
	t.Helper()
	var stdout, stderr bytes.Buffer
	cmd := ctl.NewRootCmd()
	cmd.SetOut(&stdout)
	cmd.SetErr(&stderr)
	cmd.SetArgs(args)
	if err := cmd.ExecuteContext(ctx); err != nil {
		t.Fatalf("aegisctl %v failed: %v (stderr=%s)", args, err, stderr.String())
	}
	return stdout.String()
}

func measureHTTPP95(t *testing.T, url string, samples int) time.Duration {
	t.Helper()
	client := &http.Client{
		Timeout: 3 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
		},
	}
	latencies := make([]time.Duration, 0, samples)
	for i := 0; i < samples; i++ {
		var resp *http.Response
		var err error
		var elapsed time.Duration

		// Brief retry if proxy listener is mid-rebind.
		for attempt := 0; attempt < 5; attempt++ {
			start := time.Now()
			resp, err = client.Get(url)
			elapsed = time.Since(start)
			if err == nil {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if err != nil {
			t.Fatalf("HTTP GET %s failed: %v", url, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("HTTP GET %s status = %d, want 200", url, resp.StatusCode)
		}
		latencies = append(latencies, elapsed)
	}
	slices.SortFunc(latencies, cmp.Compare)
	idx := int(float64(len(latencies)-1) * 0.95)
	return latencies[idx]
}

func pickFreeAddr(t *testing.T) string {
	t.Helper()
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("pickFreeAddr: %v", err)
	}
	addr := lis.Addr().String()
	_ = lis.Close()
	return addr
}

func stringsTrimPrefixHTTP(raw string) string {
	if len(raw) > 7 && raw[:7] == "http://" {
		return raw[7:]
	}
	return raw
}

func resolveAegisdBinary(t *testing.T, ctx context.Context) string {
	t.Helper()
	candidates := []string{
		filepath.Join("..", "..", "agent-rust", "target", "release", "aegisd"),
		filepath.Join("..", "..", "agent-rust", "target", "debug", "aegisd"),
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			abs, _ := filepath.Abs(c)
			return abs
		}
	}
	agentDir, _ := filepath.Abs(filepath.Join("..", "..", "agent-rust"))
	buildCmd := exec.CommandContext(ctx, "cargo", "build")
	buildCmd.Dir = agentDir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("failed to build aegisd for e2e test: %v\n%s", err, string(out))
	}
	return fmt.Sprintf("%s/target/debug/aegisd", agentDir)
}
