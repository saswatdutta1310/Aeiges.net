package ctl

import (
	"context"
	"fmt"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
	"github.com/spf13/cobra"
)

func newNodesCmd(opts *Options) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "nodes",
		Short: "Inspect connected aegisd agent nodes",
	}
	cmd.AddCommand(newNodesListCmd(opts))
	return cmd
}

func newNodesListCmd(opts *Options) *cobra.Command {
	return &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List registered agent nodes",
		RunE: func(cmd *cobra.Command, _ []string) error {
			client, conn, err := opts.dialOperator(cmd.Context())
			if err != nil {
				return err
			}
			defer conn.Close()

			ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
			defer cancel()

			resp, err := client.ListNodes(ctx, &aegisv1.ListNodesRequest{})
			if err != nil {
				return fmt.Errorf("list nodes: %w", err)
			}

			if opts.Output == "json" {
				return writeProtoJSON(opts.Out, resp)
			}

			tw := newTabWriter(opts.Out)
			fmt.Fprintln(tw, "NODE_ID\tHOSTNAME\tCONNECTED\tKERNEL\tGEN(APPLIED/DESIRED)\tROUTES\tSANDBOXES\tAGENT_RSS\tLAST_SEEN")
			for _, n := range resp.Nodes {
				fmt.Fprintf(
					tw,
					"%s\t%s\t%t\t%s\t%d/%d\t%d\t%d\t%s\t%s\n",
					n.NodeId,
					n.Hostname,
					n.Connected,
					n.KernelVersion,
					n.AppliedGeneration,
					n.DesiredGeneration,
					n.ActiveRoutes,
					n.ActiveSandboxes,
					formatBytes(n.AgentRssBytes),
					formatAgeNs(n.LastSeenNs),
				)
			}
			return tw.Flush()
		},
	}
}
