package ctl

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/aegis-net/aegis-hub/internal/reconciler"
	"github.com/spf13/cobra"
	"google.golang.org/grpc/metadata"
)

func newChaosCmd(opts *Options) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "chaos",
		Short: "Configure and inspect L4/L7 proxy chaos policies",
	}
	cmd.AddCommand(
		newChaosSetCmd(opts),
		newChaosClearCmd(opts),
		newChaosListCmd(opts),
	)
	return cmd
}

func newChaosSetCmd(opts *Options) *cobra.Command {
	var (
		routeID       string
		listenAddr    string
		upstreamAddr  string
		protocolStr   string
		delay         time.Duration
		jitter        time.Duration
		delayProb     float64
		dropProb      float64
		rstConn       bool
		httpStatus    uint32
		httpBody      string
		httpProb      float64
		pathPrefix    string
		methods       []string
		throttleBps   uint64
		throttleBurst uint64
		ttl           time.Duration
	)

	cmd := &cobra.Command{
		Use:   "set",
		Short: "Upsert a chaos proxy route and optional auto-reverting fault policy",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if routeID == "" {
				return fmt.Errorf("--route is required")
			}
			if delay < 0 || delay.Milliseconds() > int64(reconciler.MaxChaosDelayMs) {
				return fmt.Errorf("--delay must be between 0 and %dms", reconciler.MaxChaosDelayMs)
			}
			if jitter < 0 || jitter.Milliseconds() > int64(reconciler.MaxChaosJitterMs) {
				return fmt.Errorf("--jitter must be between 0 and %dms", reconciler.MaxChaosJitterMs)
			}
			if ttl < 0 || ttl > reconciler.MaxChaosTTL {
				return fmt.Errorf("--ttl must be between 0 and %s", reconciler.MaxChaosTTL)
			}
			if ttl > 0 && ttl < time.Millisecond {
				return fmt.Errorf("--ttl must be at least 1ms")
			}

			client, conn, err := opts.dialOperator(cmd.Context())
			if err != nil {
				return err
			}
			defer conn.Close()

			nodeID, err := opts.resolveNodeID(cmd.Context(), client, "")
			if err != nil {
				return err
			}

			var connectTimeoutMs uint32
			// Preserve existing listen/upstream/protocol/connect_timeout if updating an existing route.
			getCtx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
			dsExisting, getErr := client.GetDesiredState(getCtx, &aegisv1.GetDesiredStateRequest{NodeId: nodeID})
			cancel()
			if getErr == nil {
				for _, r := range dsExisting.ProxyRoutes {
					if r.RouteId == routeID {
						connectTimeoutMs = r.ConnectTimeoutMs
						if listenAddr == "" {
							listenAddr = r.ListenAddr
						}
						if upstreamAddr == "" {
							upstreamAddr = r.UpstreamAddr
						}
						if !cmd.Flags().Changed("protocol") {
							if r.Protocol == aegisv1.ProxyProtocol_PROXY_PROTOCOL_TCP {
								protocolStr = "tcp"
							} else {
								protocolStr = "http"
							}
						}
						break
					}
				}
			}

			if listenAddr == "" || upstreamAddr == "" {
				return fmt.Errorf("--listen and --upstream are required for new route %q", routeID)
			}

			protoKind := aegisv1.ProxyProtocol_PROXY_PROTOCOL_HTTP
			switch strings.ToLower(strings.TrimSpace(protocolStr)) {
			case "tcp", "l4":
				protoKind = aegisv1.ProxyProtocol_PROXY_PROTOCOL_TCP
			case "http", "l7", "":
				protoKind = aegisv1.ProxyProtocol_PROXY_PROTOCOL_HTTP
			default:
				return fmt.Errorf("invalid --protocol %q (use http or tcp)", protocolStr)
			}

			chaos := &aegisv1.ChaosPolicy{}
			hasFault := false

			if delay > 0 || jitter > 0 {
				prob := delayProb
				if !cmd.Flags().Changed("delay-prob") {
					prob = 1.0
				}
				chaos.Latency = &aegisv1.LatencyFault{
					Probability: prob,
					DelayMs:     uint32(delay.Milliseconds()),
					JitterMs:    uint32(jitter.Milliseconds()),
				}
				hasFault = true
			}

			if dropProb > 0 || rstConn {
				prob := dropProb
				if prob == 0 && rstConn {
					prob = 1.0
				}
				chaos.Drop = &aegisv1.DropFault{
					Probability:     prob,
					ResetConnection: rstConn,
				}
				hasFault = true
			}

			if httpStatus > 0 {
				prob := httpProb
				if !cmd.Flags().Changed("http-prob") {
					prob = 1.0
				}
				chaos.HttpFault = &aegisv1.HttpFault{
					Probability:     prob,
					StatusCode:      httpStatus,
					Body:            httpBody,
					MatchPathPrefix: pathPrefix,
					MatchMethods:    methods,
				}
				hasFault = true
			}

			if throttleBps > 0 {
				chaos.Throttle = &aegisv1.ThrottleFault{
					BytesPerSec: throttleBps,
					BurstBytes:  throttleBurst,
				}
				hasFault = true
			}

			chaos.Enabled = hasFault

			route := &aegisv1.ProxyRouteConfig{
				RouteId:          routeID,
				ListenAddr:       listenAddr,
				UpstreamAddr:     upstreamAddr,
				Protocol:         protoKind,
				Enabled:          true,
				Chaos:            chaos,
				ConnectTimeoutMs: connectTimeoutMs,
			}

			ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
			defer cancel()
			if ttl > 0 {
				ctx = metadata.AppendToOutgoingContext(ctx, "x-aegis-chaos-ttl-ms", strconv.FormatInt(ttl.Milliseconds(), 10))
			}

			ds, err := client.UpsertProxyRoute(ctx, &aegisv1.UpsertProxyRouteRequest{
				NodeId: nodeID,
				Route:  route,
			})
			if err != nil {
				return fmt.Errorf("upsert proxy route: %w", err)
			}

			if opts.Output == "json" {
				return writeProtoJSON(opts.Out, ds)
			}

			fmt.Fprintf(opts.Out, "Route %q applied on node %q (generation=%d, chaos=%t, ttl=%s)\n",
				routeID, nodeID, ds.Generation, chaos.Enabled, ttl)
			return nil
		},
	}

	f := cmd.Flags()
	f.StringVar(&routeID, "route", "", "proxy route ID (required)")
	f.StringVar(&listenAddr, "listen", "", "proxy listen address (e.g. 127.0.0.1:18080)")
	f.StringVar(&upstreamAddr, "upstream", "", "upstream target address (e.g. 127.0.0.1:8080)")
	f.StringVar(&protocolStr, "protocol", "http", "proxy protocol: http or tcp")
	f.DurationVar(&delay, "delay", 0, "injected latency delay (e.g. 200ms)")
	f.DurationVar(&jitter, "jitter", 0, "injected latency jitter (e.g. 20ms)")
	f.Float64Var(&delayProb, "delay-prob", 1.0, "latency fault probability [0.0-1.0]")
	f.Float64Var(&dropProb, "drop", 0, "packet/connection drop probability [0.0-1.0]")
	f.BoolVar(&rstConn, "rst", false, "force TCP RST via SO_LINGER on drop")
	f.Uint32Var(&httpStatus, "http-status", 0, "HTTP fault status code (e.g. 503)")
	f.StringVar(&httpBody, "http-body", "", "HTTP fault response body")
	f.Float64Var(&httpProb, "http-prob", 1.0, "HTTP fault probability [0.0-1.0]")
	f.StringVar(&pathPrefix, "path-prefix", "", "HTTP fault path prefix filter")
	f.StringSliceVar(&methods, "methods", nil, "HTTP fault method filter (e.g. GET,POST)")
	f.Uint64Var(&throttleBps, "throttle-bps", 0, "bandwidth throttle rate in bytes/sec")
	f.Uint64Var(&throttleBurst, "throttle-burst", 0, "bandwidth throttle burst capacity in bytes")
	f.DurationVar(&ttl, "ttl", 0, "auto-revert chaos rule after duration (e.g. 60s)")
	return cmd
}

func newChaosClearCmd(opts *Options) *cobra.Command {
	var (
		routeID string
		del     bool
	)

	cmd := &cobra.Command{
		Use:   "clear",
		Short: "Clear chaos faults (or delete a proxy route) on a node",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if routeID == "" {
				return fmt.Errorf("--route is required")
			}

			client, conn, err := opts.dialOperator(cmd.Context())
			if err != nil {
				return err
			}
			defer conn.Close()

			nodeID, err := opts.resolveNodeID(cmd.Context(), client, "")
			if err != nil {
				return err
			}

			ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
			defer cancel()

			var ds *aegisv1.DesiredState
			if del {
				ds, err = client.DeleteProxyRoute(ctx, &aegisv1.DeleteProxyRouteRequest{
					NodeId:  nodeID,
					RouteId: routeID,
				})
				if err != nil {
					return fmt.Errorf("delete proxy route: %w", err)
				}
			} else {
				cur, err := client.GetDesiredState(ctx, &aegisv1.GetDesiredStateRequest{NodeId: nodeID})
				if err != nil {
					return fmt.Errorf("get desired state: %w", err)
				}
				var target *aegisv1.ProxyRouteConfig
				for _, r := range cur.ProxyRoutes {
					if r.RouteId == routeID {
						target = r
						break
					}
				}
				if target == nil {
					return fmt.Errorf("route %q not found on node %q", routeID, nodeID)
				}
				target.Chaos = &aegisv1.ChaosPolicy{Enabled: false}
				ds, err = client.UpsertProxyRoute(ctx, &aegisv1.UpsertProxyRouteRequest{
					NodeId: nodeID,
					Route:  target,
				})
				if err != nil {
					return fmt.Errorf("clear chaos on route: %w", err)
				}
			}

			if opts.Output == "json" {
				return writeProtoJSON(opts.Out, ds)
			}
			action := "cleared chaos on"
			if del {
				action = "deleted"
			}
			fmt.Fprintf(opts.Out, "Successfully %s route %q on node %q (generation=%d)\n",
				action, routeID, nodeID, ds.Generation)
			return nil
		},
	}

	cmd.Flags().StringVar(&routeID, "route", "", "proxy route ID (required)")
	cmd.Flags().BoolVar(&del, "delete", false, "delete the route completely instead of only disabling chaos")
	return cmd
}

func newChaosListCmd(opts *Options) *cobra.Command {
	return &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List configured proxy routes and active chaos policies",
		RunE: func(cmd *cobra.Command, _ []string) error {
			client, conn, err := opts.dialOperator(cmd.Context())
			if err != nil {
				return err
			}
			defer conn.Close()

			nodeID, err := opts.resolveNodeID(cmd.Context(), client, "")
			if err != nil {
				return err
			}

			ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
			defer cancel()
			ds, err := client.GetDesiredState(ctx, &aegisv1.GetDesiredStateRequest{NodeId: nodeID})
			if err != nil {
				return fmt.Errorf("get desired state: %w", err)
			}

			if opts.Output == "json" {
				return writeProtoJSON(opts.Out, ds)
			}

			tw := newTabWriter(opts.Out)
			fmt.Fprintln(tw, "ROUTE_ID\tPROTO\tLISTEN\tUPSTREAM\tCHAOS\tSUMMARY")
			for _, r := range ds.ProxyRoutes {
				chaosEnabled := r.Chaos != nil && r.Chaos.Enabled
				fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%t\t%s\n",
					r.RouteId, r.Protocol.String(), r.ListenAddr, r.UpstreamAddr, chaosEnabled, summarizeChaos(r.Chaos))
			}
			return tw.Flush()
		},
	}
}

func summarizeChaos(c *aegisv1.ChaosPolicy) string {
	if c == nil || !c.Enabled {
		return "-"
	}
	var parts []string
	if c.Latency != nil && c.Latency.Probability > 0 {
		parts = append(parts, fmt.Sprintf("delay=%dms(p=%.2f)", c.Latency.DelayMs, c.Latency.Probability))
	}
	if c.Drop != nil && c.Drop.Probability > 0 {
		parts = append(parts, fmt.Sprintf("drop=%.2f(rst=%t)", c.Drop.Probability, c.Drop.ResetConnection))
	}
	if c.HttpFault != nil && c.HttpFault.Probability > 0 {
		parts = append(parts, fmt.Sprintf("http=%d(p=%.2f)", c.HttpFault.StatusCode, c.HttpFault.Probability))
	}
	if c.Throttle != nil && c.Throttle.BytesPerSec > 0 {
		parts = append(parts, fmt.Sprintf("bw=%dB/s", c.Throttle.BytesPerSec))
	}
	if len(parts) == 0 {
		return "enabled"
	}
	return strings.Join(parts, ",")
}
