package grpcapi

import (
	"context"
	"net"
	"testing"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/aegis-net/aegis-hub/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/test/bufconn"
)

func TestGRPCServicesEndToEnd(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	st, err := store.Open(ctx, store.Config{InMemory: true, RollupInterval: 10 * time.Millisecond})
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

	lis := bufconn.Listen(1024 * 1024)
	srv := grpc.NewServer()
	aegisv1.RegisterTelemetryServiceServer(srv, NewTelemetryServer(brk, st, rec, nil))
	aegisv1.RegisterControlServiceServer(srv, NewControlServer(rec, nil))
	aegisv1.RegisterOperatorServiceServer(srv, NewOperatorServer(rec))

	go func() {
		_ = srv.Serve(lis)
	}()
	defer srv.Stop()

	conn, err := grpc.NewClient(
		"passthrough:///bufnet",
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) {
			return lis.Dial()
		}),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	)
	if err != nil {
		t.Fatalf("grpc.NewClient: %v", err)
	}
	defer conn.Close()

	telClient := aegisv1.NewTelemetryServiceClient(conn)
	ctlClient := aegisv1.NewControlServiceClient(conn)
	opClient := aegisv1.NewOperatorServiceClient(conn)

	// 1. Operator configures a proxy route before agent connects
	ds, err := opClient.UpsertProxyRoute(ctx, &aegisv1.UpsertProxyRouteRequest{
		NodeId: "node-1",
		Route: &aegisv1.ProxyRouteConfig{
			RouteId:      "r-http",
			ListenAddr:   ":8080",
			UpstreamAddr: ":9090",
			Protocol:     aegisv1.ProxyProtocol_PROXY_PROTOCOL_HTTP,
			Enabled:      true,
		},
	})
	if err != nil || ds.Generation != 1 {
		t.Fatalf("UpsertProxyRoute: ds=%+v err=%v", ds, err)
	}

	// 2. Agent opens ControlService stream with stale hash -> receives ApplyState
	ctlStream, err := ctlClient.ConnectControl(ctx)
	if err != nil {
		t.Fatalf("ConnectControl: %v", err)
	}
	if err := ctlStream.Send(&aegisv1.AgentControlEvent{
		NodeId:   "node-1",
		Hostname: "arch-node",
		Payload: &aegisv1.AgentControlEvent_Hello{
			Hello: &aegisv1.AgentHello{
				AgentVersion:      "0.1.0",
				AppliedGeneration: 0,
				AppliedConfigHash: "",
			},
		},
	}); err != nil {
		t.Fatalf("send hello: %v", err)
	}

	cmd, err := ctlStream.Recv()
	if err != nil {
		t.Fatalf("recv ApplyState: %v", err)
	}
	apply := cmd.GetApplyState()
	if apply == nil || apply.ConfigHash != ds.ConfigHash {
		t.Fatalf("unexpected ApplyState: %+v", cmd)
	}

	if err := ctlStream.Send(&aegisv1.AgentControlEvent{
		NodeId: "node-1",
		Payload: &aegisv1.AgentControlEvent_ReconcileResult{
			ReconcileResult: &aegisv1.ReconcileResult{
				Generation:     apply.Generation,
				ConfigHash:     apply.ConfigHash,
				Success:        true,
				ActiveRouteIds: []string{"r-http"},
			},
		},
	}); err != nil {
		t.Fatalf("send ReconcileResult: %v", err)
	}

	// 3. Agent streams TelemetryFrame -> Broker + Store + TelemetryAck
	sub, unsub := brk.Subscribe("node-1")
	defer unsub()

	telStream, err := telClient.StreamTelemetry(ctx)
	if err != nil {
		t.Fatalf("StreamTelemetry: %v", err)
	}
	if err := telStream.Send(&aegisv1.TelemetryFrame{
		NodeId:      "node-1",
		Hostname:    "arch-node",
		Seq:         42,
		TimestampNs: 1_700_000_000_000_000_000,
		Host:        &aegisv1.HostMetrics{CpuUsagePercent: 33.3},
		ProxyFlows: []*aegisv1.ProxyFlowEvent{
			{FlowId: 1, TimestampNs: 1_700_000_000_000_000_000, RouteId: "r-http", HttpStatus: 200},
		},
	}); err != nil {
		t.Fatalf("send TelemetryFrame: %v", err)
	}

	ack, err := telStream.Recv()
	if err != nil {
		t.Fatalf("recv TelemetryAck: %v", err)
	}
	if ack.AckedSeq != 42 {
		t.Fatalf("AckedSeq = %d, want 42", ack.AckedSeq)
	}

	select {
	case frame := <-sub.C():
		if frame.Seq != 42 {
			t.Fatalf("broker frame seq = %d, want 42", frame.Seq)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for broker broadcast")
	}

	// Verify cold store persisted both flow and rollup
	flows, err := st.QueryFlows("node-1", 0, 0, 10)
	if err != nil || len(flows) != 1 {
		t.Fatalf("QueryFlows: len=%d err=%v", len(flows), err)
	}
	metrics, err := st.QueryMetrics("node-1", 0, 0, 10)
	if err != nil || len(metrics) != 1 {
		t.Fatalf("QueryMetrics: len=%d err=%v", len(metrics), err)
	}

	nodesResp, err := opClient.ListNodes(ctx, &aegisv1.ListNodesRequest{})
	if err != nil || len(nodesResp.Nodes) != 1 || !nodesResp.Nodes[0].Connected {
		t.Fatalf("ListNodes: resp=%+v err=%v", nodesResp, err)
	}
}
