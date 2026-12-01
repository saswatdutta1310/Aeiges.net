package grpcapi

import (
	"context"
	"net"
	"testing"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

func startAuthTestGRPC(t *testing.T, token string) (*grpc.ClientConn, func()) {
	t.Helper()
	brk := broker.NewBroker()
	rec, err := reconciler.NewEngine(nil, nil)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	lis := bufconn.Listen(1024 * 1024)
	srv := grpc.NewServer(ServerOptions(token)...)
	aegisv1.RegisterTelemetryServiceServer(srv, NewTelemetryServer(brk, nil, rec, nil))
	aegisv1.RegisterControlServiceServer(srv, NewControlServer(rec, nil))
	aegisv1.RegisterOperatorServiceServer(srv, NewOperatorServer(rec))

	go func() { _ = srv.Serve(lis) }()

	conn, err := grpc.NewClient(
		"passthrough:///bufnet",
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) {
			return lis.Dial()
		}),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	)
	if err != nil {
		srv.Stop()
		rec.Stop()
		t.Fatalf("grpc.NewClient: %v", err)
	}

	cleanup := func() {
		conn.Close()
		srv.Stop()
		rec.Stop()
	}
	return conn, cleanup
}

func TestGRPCAuthInterceptors(t *testing.T) {
	const secret = "grpc-secret-42"
	conn, cleanup := startAuthTestGRPC(t, secret)
	defer cleanup()

	opClient := aegisv1.NewOperatorServiceClient(conn)
	ctlClient := aegisv1.NewControlServiceClient(conn)
	telClient := aegisv1.NewTelemetryServiceClient(conn)

	withToken := func(tok string) context.Context {
		return metadata.NewOutgoingContext(context.Background(), metadata.Pairs("authorization", "Bearer "+tok))
	}

	// OperatorService unary RPC
	if _, err := opClient.ListNodes(context.Background(), &aegisv1.ListNodesRequest{}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("OperatorService no-token code = %v, want Unauthenticated", status.Code(err))
	}
	if _, err := opClient.ListNodes(withToken("wrong"), &aegisv1.ListNodesRequest{}); status.Code(err) != codes.Unauthenticated {
		t.Fatalf("OperatorService wrong-token code = %v, want Unauthenticated", status.Code(err))
	}
	if _, err := opClient.ListNodes(withToken(secret), &aegisv1.ListNodesRequest{}); err != nil {
		t.Fatalf("OperatorService right-token failed: %v", err)
	}

	// ControlService streaming RPC
	if stream, err := ctlClient.ConnectControl(context.Background()); err == nil {
		if _, recvErr := stream.Recv(); status.Code(recvErr) != codes.Unauthenticated {
			t.Fatalf("ControlService no-token code = %v, want Unauthenticated", status.Code(recvErr))
		}
	}
	ctlOK, err := ctlClient.ConnectControl(withToken(secret))
	if err != nil {
		t.Fatalf("ControlService right-token open: %v", err)
	}
	if err := ctlOK.Send(&aegisv1.AgentControlEvent{
		NodeId:  "n1",
		Payload: &aegisv1.AgentControlEvent_Hello{Hello: &aegisv1.AgentHello{}},
	}); err != nil {
		t.Fatalf("ControlService send hello: %v", err)
	}
	if _, err := ctlOK.Recv(); err != nil {
		t.Fatalf("ControlService recv ApplyState: %v", err)
	}
	_ = ctlOK.CloseSend()

	// TelemetryService streaming RPC
	if stream, err := telClient.StreamTelemetry(withToken("wrong")); err == nil {
		if _, recvErr := stream.Recv(); status.Code(recvErr) != codes.Unauthenticated {
			t.Fatalf("TelemetryService wrong-token code = %v, want Unauthenticated", status.Code(recvErr))
		}
	}
	telOK, err := telClient.StreamTelemetry(withToken(secret))
	if err != nil {
		t.Fatalf("TelemetryService right-token open: %v", err)
	}
	if err := telOK.Send(&aegisv1.TelemetryFrame{NodeId: "n1", Seq: 1}); err != nil {
		t.Fatalf("TelemetryService send frame: %v", err)
	}
	ack, err := telOK.Recv()
	if err != nil || ack.AckedSeq != 1 {
		t.Fatalf("TelemetryService recv ack: ack=%v err=%v", ack, err)
	}
	_ = telOK.CloseSend()

	// Disabled auth allows unauthenticated calls
	connOpen, cleanupOpen := startAuthTestGRPC(t, "")
	defer cleanupOpen()
	if _, err := aegisv1.NewOperatorServiceClient(connOpen).ListNodes(context.Background(), &aegisv1.ListNodesRequest{}); err != nil {
		t.Fatalf("auth-disabled ListNodes failed: %v", err)
	}
}
