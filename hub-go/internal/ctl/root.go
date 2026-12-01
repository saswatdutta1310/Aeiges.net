package ctl

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"text/tabwriter"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/spf13/cobra"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

const (
	defaultGRPCAddr = "127.0.0.1:9090"
	defaultHTTPAddr = "http://127.0.0.1:8080"
)

// Options holds global operator CLI flags and injectable I/O streams.
type Options struct {
	HubAddr  string
	HTTPAddr string
	Token    string
	Output   string
	NodeID   string
	Out      io.Writer
	Err      io.Writer
}

// NewRootCmd constructs the root `aegisctl` Cobra command tree.
func NewRootCmd() *cobra.Command {
	opts := &Options{
		HubAddr:  envOrDefault("AEGIS_HUB_ADDR", defaultGRPCAddr),
		HTTPAddr: envOrDefault("AEGIS_HTTP_ADDR", defaultHTTPAddr),
		Token:    envOrDefault("AEGIS_AUTH_TOKEN", ""),
		Output:   "table",
		Out:      os.Stdout,
		Err:      os.Stderr,
	}

	root := &cobra.Command{
		Use:           "aegisctl",
		Short:         "Operator CLI for the Aegis-Net control plane",
		SilenceUsage:  true,
		SilenceErrors: true,
		PersistentPreRunE: func(cmd *cobra.Command, _ []string) error {
			opts.Out = cmd.OutOrStdout()
			opts.Err = cmd.ErrOrStderr()
			switch strings.ToLower(strings.TrimSpace(opts.Output)) {
			case "table", "json":
				opts.Output = strings.ToLower(strings.TrimSpace(opts.Output))
				return nil
			default:
				return fmt.Errorf("invalid --output %q: expected 'table' or 'json'", opts.Output)
			}
		},
	}

	pf := root.PersistentFlags()
	pf.StringVar(&opts.HubAddr, "hub", opts.HubAddr, "aegis-hub gRPC address (host:port or unix:///path/to.sock)")
	pf.StringVar(&opts.HTTPAddr, "http-hub", opts.HTTPAddr, "aegis-hub HTTP/WebSocket address (e.g. http://127.0.0.1:8080)")
	pf.StringVar(&opts.Token, "token", opts.Token, "bearer auth token for aegis-hub (or AEGIS_AUTH_TOKEN)")
	pf.StringVarP(&opts.Output, "output", "o", opts.Output, "output format: table or json")
	pf.StringVarP(&opts.NodeID, "node", "n", "", "target agent node ID (auto-selected if single node connected)")

	root.AddCommand(
		newNodesCmd(opts),
		newTopCmd(opts),
		newChaosCmd(opts),
		newSandboxCmd(opts),
	)

	return root
}

type bearerTokenCredentials struct {
	token string
}

func (b bearerTokenCredentials) GetRequestMetadata(_ context.Context, _ ...string) (map[string]string, error) {
	return map[string]string{
		"authorization": "Bearer " + b.token,
	}, nil
}

func (b bearerTokenCredentials) RequireTransportSecurity() bool {
	return false
}

func (o *Options) dialOperator(ctx context.Context) (aegisv1.OperatorServiceClient, *grpc.ClientConn, error) {
	target := normalizeGRPCTarget(o.HubAddr)
	dialOpts := []grpc.DialOption{
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	}
	if o.Token != "" {
		dialOpts = append(dialOpts, grpc.WithPerRPCCredentials(bearerTokenCredentials{token: o.Token}))
	}
	conn, err := grpc.NewClient(target, dialOpts...)
	if err != nil {
		return nil, nil, fmt.Errorf("dial hub %q: %w", target, err)
	}
	// Verify initial context isn't already canceled before returning client.
	if err := ctx.Err(); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	return aegisv1.NewOperatorServiceClient(conn), conn, nil
}

func normalizeGRPCTarget(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultGRPCAddr
	}
	if strings.HasPrefix(trimmed, "/") {
		return "unix://" + trimmed
	}
	if strings.HasPrefix(trimmed, "unix:") && !strings.HasPrefix(trimmed, "unix://") {
		return "unix://" + strings.TrimPrefix(trimmed, "unix:")
	}
	if strings.HasPrefix(trimmed, "tcp://") {
		return strings.TrimPrefix(trimmed, "tcp://")
	}
	if strings.HasPrefix(trimmed, "http://") || strings.HasPrefix(trimmed, "https://") {
		if u, err := url.Parse(trimmed); err == nil && u.Host != "" {
			return u.Host
		}
	}
	return trimmed
}

func (o *Options) resolveNodeID(ctx context.Context, client aegisv1.OperatorServiceClient, override string) (string, error) {
	if id := strings.TrimSpace(override); id != "" {
		return id, nil
	}
	if id := strings.TrimSpace(o.NodeID); id != "" {
		return id, nil
	}
	callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	resp, err := client.ListNodes(callCtx, &aegisv1.ListNodesRequest{})
	if err != nil {
		return "", fmt.Errorf("auto-resolve node via ListNodes: %w", err)
	}
	if len(resp.Nodes) == 1 {
		return resp.Nodes[0].NodeId, nil
	}
	if len(resp.Nodes) == 0 {
		return "", errors.New("no nodes registered on hub; pass --node explicitly")
	}
	return "", fmt.Errorf("multiple nodes registered (%d); specify --node", len(resp.Nodes))
}

func (o *Options) httpBaseURL() string {
	base := strings.TrimSpace(o.HTTPAddr)
	if base == "" {
		return defaultHTTPAddr
	}
	if !strings.HasPrefix(base, "http://") && !strings.HasPrefix(base, "https://") {
		base = "http://" + base
	}
	return strings.TrimRight(base, "/")
}

func (o *Options) wsURL(nodeID string) (string, error) {
	u, err := url.Parse(o.httpBaseURL())
	if err != nil {
		return "", fmt.Errorf("parse http-hub URL: %w", err)
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	default:
		u.Scheme = "ws"
	}
	u.Path = "/ws"
	if nodeID != "" {
		q := u.Query()
		q.Set("node", nodeID)
		u.RawQuery = q.Encode()
	}
	return u.String(), nil
}

func newTabWriter(w io.Writer) *tabwriter.Writer {
	return tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
}

func writeProtoJSON(w io.Writer, msg proto.Message) error {
	b, err := protojson.MarshalOptions{
		EmitUnpopulated: true,
		Multiline:       true,
		Indent:          "  ",
	}.Marshal(msg)
	if err != nil {
		return fmt.Errorf("marshal proto json: %w", err)
	}
	_, err = fmt.Fprintln(w, string(b))
	return err
}

func writeAnyJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func formatBytes(b uint64) string {
	const (
		kib = 1024
		mib = 1024 * kib
		gib = 1024 * mib
	)
	switch {
	case b >= gib:
		return fmt.Sprintf("%.2f GiB", float64(b)/float64(gib))
	case b >= mib:
		return fmt.Sprintf("%.2f MiB", float64(b)/float64(mib))
	case b >= kib:
		return fmt.Sprintf("%.1f KiB", float64(b)/float64(kib))
	default:
		return fmt.Sprintf("%d B", b)
	}
}

func formatAgeNs(tsNs uint64) string {
	if tsNs == 0 {
		return "-"
	}
	t := time.Unix(0, int64(tsNs))
	d := time.Since(t)
	if d < 0 {
		d = 0
	}
	return d.Round(time.Millisecond).String() + " ago"
}

func (o *Options) httpJSONRequest(ctx context.Context, method, targetURL string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, targetURL, body)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if o.Token != "" {
		req.Header.Set("Authorization", "Bearer "+o.Token)
	}
	client := &http.Client{Timeout: 5 * time.Second}
	return client.Do(req)
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
