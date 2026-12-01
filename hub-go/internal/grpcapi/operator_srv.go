package grpcapi

import (
	"context"
	"errors"
	"strconv"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

const chaosTTLMetadataKey = "x-aegis-chaos-ttl-ms"

// OperatorServer implements aegis.v1.OperatorServiceServer.
type OperatorServer struct {
	aegisv1.UnimplementedOperatorServiceServer
	reconciler *reconciler.Engine
}

// NewOperatorServer constructs an OperatorServiceServer backed by the reconciler engine.
func NewOperatorServer(rec *reconciler.Engine) *OperatorServer {
	return &OperatorServer{reconciler: rec}
}

func (s *OperatorServer) ListNodes(context.Context, *aegisv1.ListNodesRequest) (*aegisv1.ListNodesResponse, error) {
	return &aegisv1.ListNodesResponse{
		Nodes: s.reconciler.ListNodes(),
	}, nil
}

func (s *OperatorServer) GetDesiredState(_ context.Context, req *aegisv1.GetDesiredStateRequest) (*aegisv1.DesiredState, error) {
	if req == nil || req.NodeId == "" {
		return nil, status.Error(codes.InvalidArgument, "node_id is required")
	}
	ds, err := s.reconciler.GetDesiredState(req.NodeId)
	if err != nil {
		return nil, mapReconcilerErr(err)
	}
	return ds, nil
}

func (s *OperatorServer) UpsertProxyRoute(ctx context.Context, req *aegisv1.UpsertProxyRouteRequest) (*aegisv1.DesiredState, error) {
	if req == nil || req.NodeId == "" || req.Route == nil || req.Route.RouteId == "" {
		return nil, status.Error(codes.InvalidArgument, "node_id and route.route_id are required")
	}
	var chaosTTL time.Duration
	if md, ok := metadata.FromIncomingContext(ctx); ok {
		if vals := md.Get(chaosTTLMetadataKey); len(vals) > 0 {
			ms, err := strconv.ParseInt(vals[0], 10, 64)
			if err != nil || ms < 0 {
				return nil, status.Errorf(codes.InvalidArgument, "invalid %s metadata", chaosTTLMetadataKey)
			}
			if ms > int64(reconciler.MaxChaosTTL/time.Millisecond) {
				return nil, status.Errorf(codes.InvalidArgument, "%s exceeds maximum %s", chaosTTLMetadataKey, reconciler.MaxChaosTTL)
			}
			chaosTTL = time.Duration(ms) * time.Millisecond
		}
	}
	ds, _, err := s.reconciler.UpsertProxyRoute(req.NodeId, req.Route, chaosTTL)
	if err != nil {
		return nil, mapReconcilerErr(err)
	}
	return ds, nil
}

func (s *OperatorServer) DeleteProxyRoute(_ context.Context, req *aegisv1.DeleteProxyRouteRequest) (*aegisv1.DesiredState, error) {
	if req == nil || req.NodeId == "" || req.RouteId == "" {
		return nil, status.Error(codes.InvalidArgument, "node_id and route_id are required")
	}
	ds, err := s.reconciler.DeleteProxyRoute(req.NodeId, req.RouteId)
	if err != nil {
		return nil, mapReconcilerErr(err)
	}
	return ds, nil
}

func (s *OperatorServer) UpsertSandbox(_ context.Context, req *aegisv1.UpsertSandboxRequest) (*aegisv1.DesiredState, error) {
	if req == nil || req.NodeId == "" || req.Sandbox == nil || req.Sandbox.SandboxId == "" {
		return nil, status.Error(codes.InvalidArgument, "node_id and sandbox.sandbox_id are required")
	}
	ds, err := s.reconciler.UpsertSandbox(req.NodeId, req.Sandbox)
	if err != nil {
		return nil, mapReconcilerErr(err)
	}
	return ds, nil
}

func (s *OperatorServer) DeleteSandbox(_ context.Context, req *aegisv1.DeleteSandboxRequest) (*aegisv1.DesiredState, error) {
	if req == nil || req.NodeId == "" || req.SandboxId == "" {
		return nil, status.Error(codes.InvalidArgument, "node_id and sandbox_id are required")
	}
	ds, err := s.reconciler.DeleteSandbox(req.NodeId, req.SandboxId)
	if err != nil {
		return nil, mapReconcilerErr(err)
	}
	return ds, nil
}

func mapReconcilerErr(err error) error {
	if errors.Is(err, reconciler.ErrInvalidArgument) {
		return status.Error(codes.InvalidArgument, err.Error())
	}
	if errors.Is(err, reconciler.ErrNodeNotConnected) {
		return status.Error(codes.Unavailable, err.Error())
	}
	return status.Error(codes.Internal, err.Error())
}
