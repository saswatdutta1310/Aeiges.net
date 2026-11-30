package httpapi

import (
	"fmt"
	"net/http"
	"strings"
)

// handleMetrics exposes Prometheus text format metrics (version 0.0.4) without heavy client deps.
func (s *Server) handleMetrics(w http.ResponseWriter, _ *http.Request) {
	var b strings.Builder

	nodes := s.reconciler.ListNodes()
	connected := 0
	for _, n := range nodes {
		if n.Connected {
			connected++
		}
	}

	writeMetricHeader(&b, "aegis_hub_telemetry_frames_published_total", "Total telemetry frames published to broker.", "counter")
	fmt.Fprintf(&b, "aegis_hub_telemetry_frames_published_total %d\n", s.broker.TotalPublished())

	writeMetricHeader(&b, "aegis_hub_telemetry_broadcast_dropped_total", "Total telemetry frames dropped due to slow WebSocket subscribers.", "counter")
	fmt.Fprintf(&b, "aegis_hub_telemetry_broadcast_dropped_total %d\n", s.broker.TotalDropped())

	writeMetricHeader(&b, "aegis_hub_ws_subscribers", "Number of active WebSocket telemetry subscribers.", "gauge")
	fmt.Fprintf(&b, "aegis_hub_ws_subscribers %d\n", s.broker.SubscriberCount())

	writeMetricHeader(&b, "aegis_hub_nodes_total", "Total known agent nodes.", "gauge")
	fmt.Fprintf(&b, "aegis_hub_nodes_total %d\n", len(nodes))

	writeMetricHeader(&b, "aegis_hub_nodes_connected", "Number of currently connected agent nodes.", "gauge")
	fmt.Fprintf(&b, "aegis_hub_nodes_connected %d\n", connected)

	writeMetricHeader(&b, "aegis_hub_chaos_active_ttls", "Number of active auto-reverting chaos TTL timers.", "gauge")
	fmt.Fprintf(&b, "aegis_hub_chaos_active_ttls %d\n", s.reconciler.ActiveChaosCount())

	writeMetricHeader(&b, "aegis_node_desired_generation", "Hub desired state generation per node.", "gauge")
	writeMetricHeader(&b, "aegis_node_applied_generation", "Agent applied state generation per node.", "gauge")
	writeMetricHeader(&b, "aegis_node_agent_rss_bytes", "Agent daemon RSS memory footprint in bytes.", "gauge")
	for _, n := range nodes {
		nid := escapeLabel(n.NodeId)
		host := escapeLabel(n.Hostname)
		fmt.Fprintf(&b, "aegis_node_desired_generation{node_id=\"%s\",hostname=\"%s\"} %d\n", nid, host, n.DesiredGeneration)
		fmt.Fprintf(&b, "aegis_node_applied_generation{node_id=\"%s\",hostname=\"%s\"} %d\n", nid, host, n.AppliedGeneration)
		fmt.Fprintf(&b, "aegis_node_agent_rss_bytes{node_id=\"%s\",hostname=\"%s\"} %d\n", nid, host, n.AgentRssBytes)
	}

	snapshots := s.broker.AllSnapshots()
	if len(snapshots) > 0 {
		writeMetricHeader(&b, "aegis_node_cpu_usage_percent", "Host aggregate CPU usage percent.", "gauge")
		writeMetricHeader(&b, "aegis_node_memory_total_bytes", "Host total physical memory in bytes.", "gauge")
		writeMetricHeader(&b, "aegis_node_memory_available_bytes", "Host available physical memory in bytes.", "gauge")
		writeMetricHeader(&b, "aegis_node_load_avg_1m", "Host 1-minute load average.", "gauge")
		writeMetricHeader(&b, "aegis_node_psi_cpu_some_avg10", "Linux PSI CPU some avg10.", "gauge")
		writeMetricHeader(&b, "aegis_node_proxy_requests_total", "Total proxy requests handled per route.", "counter")
		writeMetricHeader(&b, "aegis_node_proxy_faults_injected_total", "Total chaos faults injected per route.", "counter")
		writeMetricHeader(&b, "aegis_node_proxy_dropped_connections_total", "Total dropped proxy connections per route.", "counter")

		for _, snap := range snapshots {
			nid := escapeLabel(snap.NodeId)
			host := escapeLabel(snap.Hostname)
			if snap.Host != nil {
				fmt.Fprintf(&b, "aegis_node_cpu_usage_percent{node_id=\"%s\",hostname=\"%s\"} %.4f\n", nid, host, snap.Host.CpuUsagePercent)
				fmt.Fprintf(&b, "aegis_node_memory_total_bytes{node_id=\"%s\",hostname=\"%s\"} %d\n", nid, host, snap.Host.MemTotalBytes)
				fmt.Fprintf(&b, "aegis_node_memory_available_bytes{node_id=\"%s\",hostname=\"%s\"} %d\n", nid, host, snap.Host.MemAvailableBytes)
				fmt.Fprintf(&b, "aegis_node_load_avg_1m{node_id=\"%s\",hostname=\"%s\"} %.4f\n", nid, host, snap.Host.LoadAvg_1M)
				if snap.Host.PsiCpu != nil {
					fmt.Fprintf(&b, "aegis_node_psi_cpu_some_avg10{node_id=\"%s\",hostname=\"%s\"} %.4f\n", nid, host, snap.Host.PsiCpu.SomeAvg10)
				}
			}
			for _, rs := range snap.ProxyStats {
				rid := escapeLabel(rs.RouteId)
				fmt.Fprintf(&b, "aegis_node_proxy_requests_total{node_id=\"%s\",route_id=\"%s\"} %d\n", nid, rid, rs.TotalRequests)
				fmt.Fprintf(&b, "aegis_node_proxy_faults_injected_total{node_id=\"%s\",route_id=\"%s\"} %d\n", nid, rid, rs.FaultsInjected)
				fmt.Fprintf(&b, "aegis_node_proxy_dropped_connections_total{node_id=\"%s\",route_id=\"%s\"} %d\n", nid, rid, rs.DroppedConnections)
			}
		}
	}

	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(b.String()))
}

func writeMetricHeader(b *strings.Builder, name, help, metricType string) {
	fmt.Fprintf(b, "# HELP %s %s\n", name, help)
	fmt.Fprintf(b, "# TYPE %s %s\n", name, metricType)
}

func escapeLabel(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "\n", `\n`)
	return s
}
