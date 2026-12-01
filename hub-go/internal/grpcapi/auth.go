package grpcapi

import (
	"context"
	"crypto/subtle"
	"strings"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

// ServerOptions returns gRPC server interceptors enforcing bearer-token authentication when token is non-empty.
func ServerOptions(token string) []grpc.ServerOption {
	if token == "" {
		return nil
	}
	return []grpc.ServerOption{
		grpc.UnaryInterceptor(UnaryAuthInterceptor(token)),
		grpc.StreamInterceptor(StreamAuthInterceptor(token)),
	}
}

// UnaryAuthInterceptor enforces bearer-token metadata authentication on unary RPCs when token is non-empty.
func UnaryAuthInterceptor(token string) grpc.UnaryServerInterceptor {
	return func(ctx context.Context, req any, _ *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (any, error) {
		if err := authorizeContext(ctx, token); err != nil {
			return nil, err
		}
		return handler(ctx, req)
	}
}

// StreamAuthInterceptor enforces bearer-token metadata authentication on streaming RPCs when token is non-empty.
func StreamAuthInterceptor(token string) grpc.StreamServerInterceptor {
	return func(srv any, ss grpc.ServerStream, _ *grpc.StreamServerInfo, handler grpc.StreamHandler) error {
		if err := authorizeContext(ss.Context(), token); err != nil {
			return err
		}
		return handler(srv, ss)
	}
}

func authorizeContext(ctx context.Context, expected string) error {
	if expected == "" {
		return nil
	}
	md, ok := metadata.FromIncomingContext(ctx)
	if !ok {
		return status.Error(codes.Unauthenticated, "missing authorization metadata")
	}
	for _, raw := range md.Get("authorization") {
		tok := extractBearerToken(raw)
		if subtle.ConstantTimeCompare([]byte(tok), []byte(expected)) == 1 {
			return nil
		}
	}
	return status.Error(codes.Unauthenticated, "invalid or missing authorization token")
}

func extractBearerToken(raw string) string {
	const prefix = "Bearer "
	if len(raw) >= len(prefix) && strings.EqualFold(raw[:len(prefix)], prefix) {
		return raw[len(prefix):]
	}
	return raw
}
