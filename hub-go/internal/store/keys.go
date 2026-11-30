package store

import (
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
)

const (
	prefixFlow    = "flow/"
	prefixMetric  = "metric/"
	prefixSandbox = "sandbox/"
	prefixDesired = "desired/"
	prefixNode    = "node/"
)

var ErrInvalidKey = errors.New("store: invalid key format")

func sanitizeSegment(s string) string {
	return strings.ReplaceAll(s, "/", "_")
}

// FlowKey encodes a flow key as `flow/<node>/<unix_ns_be>`.
func FlowKey(nodeID string, unixNs uint64) []byte {
	return encodeTimeKey(prefixFlow, nodeID, unixNs)
}

// FlowEventKey encodes a unique flow event key as `flow/<node>/<unix_ns_be>/<flow_id_be>`.
// Keeping `<unix_ns_be>` right after `flow/<node>/` preserves strict chronological LSM ordering
// while allowing multiple flow events within the same nanosecond.
func FlowEventKey(nodeID string, unixNs uint64, flowID uint64) []byte {
	prefix := FlowPrefix(nodeID)
	key := make([]byte, len(prefix)+8+1+8)
	copy(key, prefix)
	binary.BigEndian.PutUint64(key[len(prefix):len(prefix)+8], unixNs)
	key[len(prefix)+8] = '/'
	binary.BigEndian.PutUint64(key[len(prefix)+9:], flowID)
	return key
}

// FlowPrefix returns the BadgerDB prefix `flow/<node>/`.
func FlowPrefix(nodeID string) []byte {
	return []byte(prefixFlow + sanitizeSegment(nodeID) + "/")
}

// MetricKey encodes a metric rollup key as `metric/<node>/<unix_ns_be>`.
func MetricKey(nodeID string, unixNs uint64) []byte {
	return encodeTimeKey(prefixMetric, nodeID, unixNs)
}

// MetricPrefix returns the BadgerDB prefix `metric/<node>/`.
func MetricPrefix(nodeID string) []byte {
	return []byte(prefixMetric + sanitizeSegment(nodeID) + "/")
}

// SandboxKey encodes a sandbox status transition key as `sandbox/<node>/<unix_ns_be>/<sandbox_id>`.
func SandboxKey(nodeID string, unixNs uint64, sandboxID string) []byte {
	prefix := SandboxPrefix(nodeID)
	sb := sanitizeSegment(sandboxID)
	key := make([]byte, len(prefix)+8+1+len(sb))
	copy(key, prefix)
	binary.BigEndian.PutUint64(key[len(prefix):len(prefix)+8], unixNs)
	key[len(prefix)+8] = '/'
	copy(key[len(prefix)+9:], sb)
	return key
}

// SandboxPrefix returns the BadgerDB prefix `sandbox/<node>/`.
func SandboxPrefix(nodeID string) []byte {
	return []byte(prefixSandbox + sanitizeSegment(nodeID) + "/")
}

// DesiredStateKey encodes `desired/<node>`.
func DesiredStateKey(nodeID string) []byte {
	return []byte(prefixDesired + sanitizeSegment(nodeID))
}

// DesiredStatePrefix returns `desired/`.
func DesiredStatePrefix() []byte {
	return []byte(prefixDesired)
}

// NodeMetaKey encodes `node/<node>`.
func NodeMetaKey(nodeID string) []byte {
	return []byte(prefixNode + sanitizeSegment(nodeID))
}

// NodeMetaPrefix returns `node/`.
func NodeMetaPrefix() []byte {
	return []byte(prefixNode)
}

func encodeTimeKey(prefix, nodeID string, unixNs uint64) []byte {
	node := sanitizeSegment(nodeID)
	// Layout: <prefix><node>/<8-byte big-endian uint64>
	buf := make([]byte, len(prefix)+len(node)+1+8)
	n := copy(buf, prefix)
	n += copy(buf[n:], node)
	buf[n] = '/'
	binary.BigEndian.PutUint64(buf[n+1:], unixNs)
	return buf
}

// DecodeTimestampKey extracts the node ID and big-endian uint64 timestamp from a
// `flow/<node>/<unix_ns_be>[/...]` or `metric/<node>/<unix_ns_be>` key.
func DecodeTimestampKey(key []byte, expectedPrefix string) (nodeID string, unixNs uint64, err error) {
	if len(key) < len(expectedPrefix)+1+8 {
		return "", 0, fmt.Errorf("%w: key too short", ErrInvalidKey)
	}
	if string(key[:len(expectedPrefix)]) != expectedPrefix {
		return "", 0, fmt.Errorf("%w: unexpected prefix", ErrInvalidKey)
	}
	rest := key[len(expectedPrefix):]
	slashIdx := -1
	for i, b := range rest {
		if b == '/' {
			slashIdx = i
			break
		}
	}
	if slashIdx <= 0 || len(rest) < slashIdx+1+8 {
		return "", 0, fmt.Errorf("%w: malformed node/timestamp boundary", ErrInvalidKey)
	}
	nodeID = string(rest[:slashIdx])
	unixNs = binary.BigEndian.Uint64(rest[slashIdx+1 : slashIdx+1+8])
	return nodeID, unixNs, nil
}
