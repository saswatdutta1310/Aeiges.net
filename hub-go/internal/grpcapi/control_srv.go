package grpcapi

import (
	"errors"
	"io"
	"log/slog"
	"sync"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// ControlServer implements aegis.v1.ControlServiceServer.
type ControlServer struct {
	aegisv1.UnimplementedControlServiceServer
	reconciler *reconciler.Engine
	logger     *slog.Logger
}

// NewControlServer creates a ControlServiceServer backed by the reconciler engine.
func NewControlServer(rec *reconciler.Engine, logger *slog.Logger) *ControlServer {
	if logger == nil {
		logger = slog.Default()
	}
	return &ControlServer{
		reconciler: rec,
		logger:     logger,
	}
}

// ConnectControl maintains the persistent bidirectional control channel with an aegisd agent.
func (s *ControlServer) ConnectControl(stream grpc.BidiStreamingServer[aegisv1.AgentControlEvent, aegisv1.HubControlCommand]) error {
	ctx := stream.Context()

	var (
		nodeID     string
		unregister func()
		writerWG   sync.WaitGroup
		sendErrCh  = make(chan error, 1)
	)

	defer func() {
		if unregister != nil {
			unregister()
		}
		writerWG.Wait()
	}()

	startSession := func(ev *aegisv1.AgentControlEvent, hello *aegisv1.AgentHello) error {
		cmdCh, unreg, err := s.reconciler.RegisterAgent(ev.NodeId, ev.Hostname, hello)
		if err != nil {
			return status.Errorf(codes.InvalidArgument, "register agent: %v", err)
		}
		nodeID = ev.NodeId
		unregister = unreg

		writerWG.Add(1)
		go func() {
			defer writerWG.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case cmd, ok := <-cmdCh:
					if !ok {
						return
					}
					if err := stream.Send(cmd); err != nil {
						select {
						case sendErrCh <- err:
						default:
						}
						return
					}
				}
			}
		}()
		return nil
	}

	for {
		select {
		case err := <-sendErrCh:
			return err
		default:
		}

		ev, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if ev.NodeId == "" {
			return status.Error(codes.InvalidArgument, "AgentControlEvent.node_id must not be empty")
		}

		switch payload := ev.Payload.(type) {
		case *aegisv1.AgentControlEvent_Hello:
			if unregister != nil {
				unregister()
				writerWG.Wait()
				unregister = nil
			}
			if err := startSession(ev, payload.Hello); err != nil {
				return err
			}
			s.logger.Info("agent control stream connected",
				"node_id", ev.NodeId,
				"hostname", ev.Hostname,
				"applied_gen", payload.Hello.GetAppliedGeneration(),
			)

		case *aegisv1.AgentControlEvent_ReconcileResult:
			if unregister == nil {
				if err := startSession(ev, nil); err != nil {
					return err
				}
			}
			s.reconciler.HandleReconcileResult(nodeID, payload.ReconcileResult)

		case *aegisv1.AgentControlEvent_Heartbeat:
			if unregister == nil {
				if err := startSession(ev, nil); err != nil {
					return err
				}
			}
			s.reconciler.HandleHeartbeat(nodeID, ev.Hostname, payload.Heartbeat)

		default:
			if unregister == nil {
				if err := startSession(ev, nil); err != nil {
					return err
				}
			}
		}
	}
}
