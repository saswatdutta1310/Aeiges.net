package ctl

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/spf13/cobra"
	"google.golang.org/protobuf/encoding/protojson"
)

func newSandboxCmd(opts *Options) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "sandbox",
		Short: "Manage Linux namespace and cgroups v2 process sandboxes",
	}
	cmd.AddCommand(
		newSandboxCreateCmd(opts),
		newSandboxListCmd(opts),
		newSandboxStopCmd(opts),
		newSandboxRemoveCmd(opts),
	)
	return cmd
}

func newSandboxCreateCmd(opts *Options) *cobra.Command {
	var (
		id         string
		name       string
		memStr     string
		memHighStr string
		cpuQuota   uint64
		cpuPeriod  uint64
		pidsMax    uint64
		workDir    string
		envVars    []string
		isoPID     bool
		isoNet     bool
		isoMnt     bool
		isoUTS     bool
		isoIPC     bool
		isoUser    bool
	)

	cmd := &cobra.Command{
		Use:   "create [flags] -- <cmd> [args...]",
		Short: "Create and start an isolated sandbox workload",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if id == "" {
				return fmt.Errorf("--id is required")
			}
			if name == "" {
				name = id
			}

			memBytes, err := parseByteSize(memStr)
			if err != nil {
				return fmt.Errorf("invalid --mem %q: %w", memStr, err)
			}
			memHighBytes, err := parseByteSize(memHighStr)
			if err != nil {
				return fmt.Errorf("invalid --mem-high %q: %w", memHighStr, err)
			}

			envMap := make(map[string]string, len(envVars))
			for _, kv := range envVars {
				k, v, ok := strings.Cut(kv, "=")
				if !ok || k == "" {
					return fmt.Errorf("invalid --env %q: expected KEY=VAL", kv)
				}
				envMap[k] = v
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

			spec := &aegisv1.SandboxSpec{
				SandboxId:  id,
				Name:       name,
				Command:    args[0],
				Args:       args[1:],
				WorkingDir: workDir,
				Env:        envMap,
				Namespaces: &aegisv1.NamespaceConfig{
					IsolatePid:  isoPID,
					IsolateNet:  isoNet,
					IsolateMnt:  isoMnt,
					IsolateUts:  isoUTS,
					IsolateIpc:  isoIPC,
					IsolateUser: isoUser,
				},
				CgroupLimits: &aegisv1.CgroupLimits{
					MemoryMaxBytes:  memBytes,
					MemoryHighBytes: memHighBytes,
					CpuQuotaUs:      cpuQuota,
					CpuPeriodUs:     cpuPeriod,
					PidsMax:         pidsMax,
				},
				DesiredState: aegisv1.SandboxDesiredState_SANDBOX_DESIRED_RUNNING,
			}

			ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
			defer cancel()
			ds, err := client.UpsertSandbox(ctx, &aegisv1.UpsertSandboxRequest{
				NodeId:  nodeID,
				Sandbox: spec,
			})
			if err != nil {
				return fmt.Errorf("upsert sandbox: %w", err)
			}

			if opts.Output == "json" {
				return writeProtoJSON(opts.Out, ds)
			}
			fmt.Fprintf(opts.Out, "Sandbox %q scheduled on node %q (generation=%d, mem_max=%s, cpu_quota=%dus/%dus)\n",
				id, nodeID, ds.Generation, formatBytes(memBytes), cpuQuota, cpuPeriod)
			return nil
		},
	}

	f := cmd.Flags()
	f.StringVar(&id, "id", "", "sandbox ID (required)")
	f.StringVar(&name, "name", "", "sandbox display name (defaults to --id)")
	f.StringVar(&memStr, "mem", "0", "cgroup v2 memory.max (e.g. 128M, 1G)")
	f.StringVar(&memHighStr, "mem-high", "0", "cgroup v2 memory.high (e.g. 96M)")
	f.Uint64Var(&cpuQuota, "cpu", 0, "cgroup v2 cpu.max quota in microseconds (e.g. 50000)")
	f.Uint64Var(&cpuPeriod, "cpu-period", 100000, "cgroup v2 cpu.max period in microseconds")
	f.Uint64Var(&pidsMax, "pids", 0, "cgroup v2 pids.max limit")
	f.StringVar(&workDir, "workdir", "", "working directory inside sandbox")
	f.StringArrayVar(&envVars, "env", nil, "environment variable KEY=VALUE")
	f.BoolVar(&isoPID, "isolate-pid", false, "isolate PID namespace (CLONE_NEWPID)")
	f.BoolVar(&isoNet, "isolate-net", false, "isolate network namespace (CLONE_NEWNET)")
	f.BoolVar(&isoMnt, "isolate-mnt", false, "isolate mount namespace (CLONE_NEWNS)")
	f.BoolVar(&isoUTS, "isolate-uts", false, "isolate UTS namespace (CLONE_NEWUTS)")
	f.BoolVar(&isoIPC, "isolate-ipc", false, "isolate IPC namespace (CLONE_NEWIPC)")
	f.BoolVar(&isoUser, "isolate-user", false, "isolate user namespace (CLONE_NEWUSER)")
	return cmd
}

func newSandboxListCmd(opts *Options) *cobra.Command {
	return &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List sandboxes and live cgroups v2 status",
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

			liveByID := fetchLiveSandboxStatuses(ctx, opts, nodeID)

			if opts.Output == "json" {
				type combined struct {
					NodeID    string           `json:"node_id"`
					Sandboxes []map[string]any `json:"sandboxes"`
				}
				rows := make([]map[string]any, 0, len(ds.Sandboxes))
				for _, sb := range ds.Sandboxes {
					entry := map[string]any{
						"sandbox_id":    sb.SandboxId,
						"name":          sb.Name,
						"command":       sb.Command,
						"desired_state": sb.DesiredState.String(),
					}
					if st, ok := liveByID[sb.SandboxId]; ok {
						entry["pid"] = st.Pid
						entry["state"] = st.State.String()
						entry["memory_current_bytes"] = st.MemoryCurrentBytes
						entry["cpu_usage_usec"] = st.CpuUsageUsec
						entry["exit_code"] = st.ExitCode
					}
					rows = append(rows, entry)
				}
				return writeAnyJSON(opts.Out, combined{NodeID: nodeID, Sandboxes: rows})
			}

			tw := newTabWriter(opts.Out)
			fmt.Fprintln(tw, "SANDBOX_ID\tDESIRED\tLIVE_STATE\tPID\tMEM(CUR/MAX)\tCPU_USEC\tCOMMAND")
			for _, sb := range ds.Sandboxes {
				liveState := "-"
				var pid uint32
				var memCur, cpuUsec uint64
				if st, ok := liveByID[sb.SandboxId]; ok {
					liveState = st.State.String()
					pid = st.Pid
					memCur = st.MemoryCurrentBytes
					cpuUsec = st.CpuUsageUsec
				}
				var memMax uint64
				if sb.CgroupLimits != nil {
					memMax = sb.CgroupLimits.MemoryMaxBytes
				}
				fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%s/%s\t%d\t%s\n",
					sb.SandboxId, sb.DesiredState.String(), liveState, pid,
					formatBytes(memCur), formatBytes(memMax), cpuUsec, sb.Command)
			}
			return tw.Flush()
		},
	}
}

func newSandboxStopCmd(opts *Options) *cobra.Command {
	var (
		id   string
		kill bool
	)

	cmd := &cobra.Command{
		Use:   "stop [id]",
		Short: "Stop a running sandbox on a node",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if id == "" && len(args) > 0 {
				id = args[0]
			}
			if id == "" {
				return fmt.Errorf("sandbox id is required (via --id or positional argument)")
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

			ds, err := client.GetDesiredState(ctx, &aegisv1.GetDesiredStateRequest{NodeId: nodeID})
			if err != nil {
				return fmt.Errorf("get desired state: %w", err)
			}

			var target *aegisv1.SandboxSpec
			for _, sb := range ds.Sandboxes {
				if sb.SandboxId == id {
					target = sb
					break
				}
			}
			if target == nil {
				return fmt.Errorf("sandbox %q not found on node %q", id, nodeID)
			}

			target.DesiredState = aegisv1.SandboxDesiredState_SANDBOX_DESIRED_STOPPED
			updated, err := client.UpsertSandbox(ctx, &aegisv1.UpsertSandboxRequest{
				NodeId:  nodeID,
				Sandbox: target,
			})
			if err != nil {
				return fmt.Errorf("stop sandbox: %w", err)
			}

			if kill {
				sigURL := fmt.Sprintf("%s/api/v1/nodes/%s/sandboxes/%s/signal", opts.httpBaseURL(), url.PathEscape(nodeID), url.PathEscape(id))
				resp, sigErr := opts.httpJSONRequest(ctx, http.MethodPost, sigURL, bytes.NewBufferString(`{"signal":"KILL"}`))
				if sigErr != nil {
					return fmt.Errorf("dispatch SIGKILL signal: %w", sigErr)
				}
				bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
				_ = resp.Body.Close()
				if resp.StatusCode < 200 || resp.StatusCode >= 300 {
					return fmt.Errorf("dispatch SIGKILL signal: status %d (%s)", resp.StatusCode, strings.TrimSpace(string(bodyBytes)))
				}
			}

			if opts.Output == "json" {
				return writeProtoJSON(opts.Out, updated)
			}
			fmt.Fprintf(opts.Out, "Sandbox %q marked STOPPED on node %q (generation=%d)\n", id, nodeID, updated.Generation)
			return nil
		},
	}

	cmd.Flags().StringVar(&id, "id", "", "sandbox ID")
	cmd.Flags().BoolVar(&kill, "kill", false, "also dispatch immediate SIGKILL via hub signal API")
	return cmd
}

func newSandboxRemoveCmd(opts *Options) *cobra.Command {
	var id string

	cmd := &cobra.Command{
		Use:     "rm [id]",
		Aliases: []string{"delete"},
		Short:   "Remove a sandbox from node desired state",
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if id == "" && len(args) > 0 {
				id = args[0]
			}
			if id == "" {
				return fmt.Errorf("sandbox id is required (via --id or positional argument)")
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

			ds, err := client.DeleteSandbox(ctx, &aegisv1.DeleteSandboxRequest{
				NodeId:    nodeID,
				SandboxId: id,
			})
			if err != nil {
				return fmt.Errorf("delete sandbox: %w", err)
			}

			if opts.Output == "json" {
				return writeProtoJSON(opts.Out, ds)
			}
			fmt.Fprintf(opts.Out, "Sandbox %q removed from node %q (generation=%d)\n", id, nodeID, ds.Generation)
			return nil
		},
	}

	cmd.Flags().StringVar(&id, "id", "", "sandbox ID")
	return cmd
}

func fetchLiveSandboxStatuses(ctx context.Context, opts *Options, nodeID string) map[string]*aegisv1.SandboxStatus {
	out := make(map[string]*aegisv1.SandboxStatus)
	snapURL := fmt.Sprintf("%s/api/v1/nodes/%s/snapshot", opts.httpBaseURL(), url.PathEscape(nodeID))
	resp, err := opts.httpJSONRequest(ctx, http.MethodGet, snapURL, nil)
	if err != nil {
		return out
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return out
	}
	var raw json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		return out
	}
	var frame aegisv1.TelemetryFrame
	if err := (protojson.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(raw, &frame); err != nil {
		return out
	}
	for _, st := range frame.Sandboxes {
		out[st.SandboxId] = st
	}
	return out
}

func parseByteSize(raw string) (uint64, error) {
	s := strings.ToUpper(strings.TrimSpace(raw))
	if s == "" || s == "0" {
		return 0, nil
	}
	multipliers := []struct {
		suffix string
		mult   uint64
	}{
		{"GIB", 1024 * 1024 * 1024},
		{"GI", 1024 * 1024 * 1024},
		{"G", 1024 * 1024 * 1024},
		{"MIB", 1024 * 1024},
		{"MI", 1024 * 1024},
		{"M", 1024 * 1024},
		{"KIB", 1024},
		{"KI", 1024},
		{"K", 1024},
		{"B", 1},
	}
	for _, m := range multipliers {
		if strings.HasSuffix(s, m.suffix) {
			numPart := strings.TrimSpace(strings.TrimSuffix(s, m.suffix))
			val, err := strconv.ParseUint(numPart, 10, 64)
			if err != nil {
				return 0, err
			}
			return val * m.mult, nil
		}
	}
	return strconv.ParseUint(s, 10, 64)
}
