package reconciler

import (
	"fmt"
	"math"
	"net"
	"strconv"
	"strings"
	"time"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
)

const (
	// MaxChaosDelayMs bounds injected latency delay to 60 seconds.
	MaxChaosDelayMs uint32 = 60_000
	// MaxChaosJitterMs bounds injected latency jitter to 60 seconds.
	MaxChaosJitterMs uint32 = 60_000
	// MaxChaosTTL bounds auto-reverting chaos TTLs to 24 hours.
	MaxChaosTTL = 24 * time.Hour
	// MaxRoutesPerNode bounds the number of proxy routes configured per node.
	MaxRoutesPerNode = 64
)

// ValidateChaosTTL verifies that a chaos TTL is non-negative and within MaxChaosTTL.
func ValidateChaosTTL(ttl time.Duration) error {
	if ttl < 0 {
		return fmt.Errorf("%w: chaos ttl must be non-negative", ErrInvalidArgument)
	}
	if ttl > MaxChaosTTL {
		return fmt.Errorf("%w: chaos ttl %s exceeds maximum %s", ErrInvalidArgument, ttl, MaxChaosTTL)
	}
	return nil
}

// ValidateRouteConfig validates a ProxyRouteConfig and its optional ChaosPolicy.
func ValidateRouteConfig(route *aegisv1.ProxyRouteConfig) error {
	if route == nil || strings.TrimSpace(route.RouteId) == "" {
		return fmt.Errorf("%w: route.route_id is required", ErrInvalidArgument)
	}
	if err := validateAddr("listen_addr", route.ListenAddr); err != nil {
		return err
	}
	if err := validateAddr("upstream_addr", route.UpstreamAddr); err != nil {
		return err
	}
	if route.Chaos != nil {
		if err := ValidateChaosPolicy(route.Chaos); err != nil {
			return err
		}
	}
	return nil
}

// ValidateChaosPolicy validates all fault parameters inside a ChaosPolicy.
func ValidateChaosPolicy(chaos *aegisv1.ChaosPolicy) error {
	if chaos == nil {
		return nil
	}
	if chaos.Latency != nil {
		if err := validateProbability("latency.probability", chaos.Latency.Probability); err != nil {
			return err
		}
		if chaos.Latency.DelayMs > MaxChaosDelayMs {
			return fmt.Errorf("%w: latency.delay_ms (%d) exceeds maximum %d ms", ErrInvalidArgument, chaos.Latency.DelayMs, MaxChaosDelayMs)
		}
		if chaos.Latency.JitterMs > MaxChaosJitterMs {
			return fmt.Errorf("%w: latency.jitter_ms (%d) exceeds maximum %d ms", ErrInvalidArgument, chaos.Latency.JitterMs, MaxChaosJitterMs)
		}
	}
	if chaos.Drop != nil {
		if err := validateProbability("drop.probability", chaos.Drop.Probability); err != nil {
			return err
		}
	}
	if chaos.HttpFault != nil {
		if err := validateProbability("http_fault.probability", chaos.HttpFault.Probability); err != nil {
			return err
		}
		if chaos.HttpFault.StatusCode < 100 || chaos.HttpFault.StatusCode > 599 {
			return fmt.Errorf("%w: http_fault.status_code (%d) must be between 100 and 599", ErrInvalidArgument, chaos.HttpFault.StatusCode)
		}
	}
	return nil
}

func validateProbability(field string, p float64) error {
	if math.IsNaN(p) || math.IsInf(p, 0) || p < 0 || p > 1 {
		return fmt.Errorf("%w: %s (%v) must be within [0, 1]", ErrInvalidArgument, field, p)
	}
	return nil
}

func validateAddr(field, addr string) error {
	if strings.TrimSpace(addr) == "" {
		return fmt.Errorf("%w: %s is required", ErrInvalidArgument, field)
	}
	if addr != strings.TrimSpace(addr) || strings.ContainsAny(addr, " \t\r\n/") {
		return fmt.Errorf("%w: %s %q is malformed", ErrInvalidArgument, field, addr)
	}
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("%w: %s %q is malformed: %v", ErrInvalidArgument, field, addr, err)
	}
	if strings.ContainsAny(host, " \t\r\n/") {
		return fmt.Errorf("%w: %s %q has invalid host", ErrInvalidArgument, field, addr)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return fmt.Errorf("%w: %s %q port must be between 1 and 65535", ErrInvalidArgument, field, addr)
	}
	return nil
}
