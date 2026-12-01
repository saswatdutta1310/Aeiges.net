package ctl

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/coder/websocket"
	"github.com/spf13/cobra"
	"google.golang.org/protobuf/proto"
)

func newTopCmd(opts *Options) *cobra.Command {
	var (
		count    int
		topProcs int
	)

	cmd := &cobra.Command{
		Use:   "top [node]",
		Short: "Stream live node telemetry from aegis-hub",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			nodeOverride := ""
			if len(args) > 0 {
				nodeOverride = args[0]
			}
			nodeID := nodeOverride
			if nodeID == "" {
				nodeID = opts.NodeID
			}
			if nodeID == "" {
				client, conn, err := opts.dialOperator(cmd.Context())
				if err == nil {
					nodeID, _ = opts.resolveNodeID(cmd.Context(), client, "")
					_ = conn.Close()
				}
			}

			wsEndpoint, err := opts.wsURL(nodeID)
			if err != nil {
				return err
			}

			var dialOpts *websocket.DialOptions
			if opts.Token != "" {
				dialOpts = &websocket.DialOptions{
					HTTPHeader: http.Header{
						"Authorization": []string{"Bearer " + opts.Token},
					},
				}
			}
			dialCtx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
			conn, _, err := websocket.Dial(dialCtx, wsEndpoint, dialOpts)
			cancel()
			if err != nil {
				return fmt.Errorf("connect telemetry stream %s: %w", wsEndpoint, err)
			}
			defer conn.CloseNow()
			conn.SetReadLimit(8 << 20)

			received := 0
			for {
				msgType, payload, err := conn.Read(cmd.Context())
				if err != nil {
					if errors.Is(err, context.Canceled) || cmd.Context().Err() != nil {
						return nil
					}
					return fmt.Errorf("read telemetry frame: %w", err)
				}
				if msgType != websocket.MessageBinary {
					continue
				}

				var frame aegisv1.TelemetryFrame
				if err := proto.Unmarshal(payload, &frame); err != nil {
					return fmt.Errorf("decode telemetry frame: %w", err)
				}

				if opts.Output == "json" {
					if err := writeProtoJSON(opts.Out, &frame); err != nil {
						return err
					}
				} else {
					renderTopFrame(opts, &frame, topProcs)
				}

				received++
				if count > 0 && received >= count {
					return nil
				}
			}
		},
	}

	cmd.Flags().IntVar(&count, "count", 0, "stop after N frames (0 = stream until Ctrl+C)")
	cmd.Flags().IntVar(&topProcs, "procs", 10, "maximum processes to display per frame")
	return cmd
}

func renderTopFrame(opts *Options, f *aegisv1.TelemetryFrame, maxProcs int) {
	var (
		cpuPct  float64
		memUsed uint64
		memTot  uint64
		load1   float64
		load5   float64
		load15  float64
	)
	if f.Host != nil {
		cpuPct = f.Host.CpuUsagePercent
		memTot = f.Host.MemTotalBytes
		if memTot >= f.Host.MemAvailableBytes {
			memUsed = memTot - f.Host.MemAvailableBytes
		}
		load1, load5, load15 = f.Host.LoadAvg_1M, f.Host.LoadAvg_5M, f.Host.LoadAvg_15M
	}

	var rssBytes uint64
	var activeRoutes, activeSandboxes uint32
	if f.AgentHealth != nil {
		rssBytes = f.AgentHealth.RssBytes
		activeRoutes = f.AgentHealth.ActiveProxyRoutes
		activeSandboxes = f.AgentHealth.ActiveSandboxes
	}

	fmt.Fprintf(
		opts.Out,
		"=== Node: %s (%s) | Seq: %d | CPU: %.1f%% | Mem: %s/%s | Load: %.2f %.2f %.2f | Agent RSS: %s | Routes: %d | Sandboxes: %d ===\n",
		f.NodeId, f.Hostname, f.Seq, cpuPct,
		formatBytes(memUsed), formatBytes(memTot),
		load1, load5, load15,
		formatBytes(rssBytes), activeRoutes, activeSandboxes,
	)

	procs := slices.Clone(f.Processes)
	slices.SortFunc(procs, func(a, b *aegisv1.ProcessMetrics) int {
		if c := cmp.Compare(b.CpuPercent, a.CpuPercent); c != 0 {
			return c
		}
		return cmp.Compare(b.RssBytes, a.RssBytes)
	})
	if maxProcs > 0 && len(procs) > maxProcs {
		procs = procs[:maxProcs]
	}

	tw := newTabWriter(opts.Out)
	fmt.Fprintln(tw, "PID\tCOMM\tCPU%\tRSS\tTHREADS\tSANDBOX")
	for _, p := range procs {
		sbx := p.SandboxId
		if sbx == "" {
			sbx = "-"
		}
		fmt.Fprintf(tw, "%d\t%s\t%.1f\t%s\t%d\t%s\n",
			p.Pid, p.Comm, p.CpuPercent, formatBytes(p.RssBytes), p.NumThreads, sbx)
	}
	_ = tw.Flush()
}
