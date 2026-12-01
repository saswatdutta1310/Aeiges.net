package grpcapi

import (
	"errors"
	"io"
	"log/slog"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/broker"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/aegis-net/aegis-hub/internal/store"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

// TelemetryServer implements aegis.v1.TelemetryServiceServer.
type TelemetryServer struct {
	aegisv1.UnimplementedTelemetryServiceServer
	broker     *broker.Broker
	store      *store.Store
	reconciler *reconciler.Engine
	logger     *slog.Logger
}

// NewTelemetryServer creates a TelemetryServiceServer wired to the hot-path broker,
// cold-path BadgerDB store, and reconciler node summary tracker.
func NewTelemetryServer(b *broker.Broker, st *store.Store, rec *reconciler.Engine, logger *slog.Logger) *TelemetryServer {
	if logger == nil {
		logger = slog.Default()
	}
	return &TelemetryServer{
		broker:     b,
		store:      st,
		reconciler: rec,
		logger:     logger,
	}
}

// StreamTelemetry ingests bidirectional TelemetryFrame streams from aegisd agents
// and emits TelemetryAck watermarks and backpressure/cadence hints.
func (s *TelemetryServer) StreamTelemetry(stream grpc.BidiStreamingServer[aegisv1.TelemetryFrame, aegisv1.TelemetryAck]) error {
	_ = stream.SendHeader(metadata.MD{})
	for {
		frame, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if frame.NodeId == "" {
			return status.Error(codes.InvalidArgument, "TelemetryFrame.node_id must not be empty")
		}
		if frame.TimestampNs == 0 {
			frame.TimestampNs = uint64(time.Now().UnixNano())
		}

		// Hot path: non-blocking snapshot update + pub/sub broadcast.
		s.broker.Publish(frame)

		if s.reconciler != nil {
			s.reconciler.UpdateFromTelemetry(frame)
		}

		// Cold path: 1s host rollups, flow logs, and sandbox lifecycle transitions.
		if s.store != nil {
			if _, err := s.store.SaveMetricRollup(frame.NodeId, frame); err != nil {
				s.logger.Warn("failed to persist metric rollup", "node_id", frame.NodeId, "err", err)
			}
			if len(frame.ProxyFlows) > 0 {
				if err := s.store.SaveFlowEvents(frame.NodeId, frame.ProxyFlows); err != nil {
					s.logger.Warn("failed to persist flow events", "node_id", frame.NodeId, "err", err)
				}
			}
			if len(frame.Sandboxes) > 0 {
				if err := s.store.SaveSandboxTransitions(frame.NodeId, frame.TimestampNs, frame.Sandboxes); err != nil {
					s.logger.Warn("failed to persist sandbox transitions", "node_id", frame.NodeId, "err", err)
				}
			}
		}

		var suggestedInterval uint32
		if s.reconciler != nil {
			suggestedInterval = s.reconciler.SuggestedIntervalMs(frame.NodeId)
		}

		ack := &aegisv1.TelemetryAck{
			AckedSeq:             frame.Seq,
			ServerTimestampNs:    uint64(time.Now().UnixNano()),
			SuggestedIntervalMs:  suggestedInterval,
			HubDroppedBroadcasts: s.broker.TotalDropped(),
		}
		if err := stream.Send(ack); err != nil {
			return err
		}
	}
}
