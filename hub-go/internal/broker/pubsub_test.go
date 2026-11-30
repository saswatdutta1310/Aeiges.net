package broker

import (
	"sync"
	"testing"

	aegisv1 "github.com/aegis-net/aegis-hub/gen/aegis/v1"
)

func TestBrokerSnapshotsAndNonBlockingDrop(t *testing.T) {
	b := NewBroker()

	slowSub, unsubSlow := b.Subscribe("")
	defer unsubSlow()

	node2Sub, unsubNode2 := b.Subscribe("node-2")
	defer unsubNode2()

	if b.SubscriberCount() != 2 {
		t.Fatalf("SubscriberCount = %d, want 2", b.SubscriberCount())
	}

	const total = DefaultSubscriberBuffer + 36 // 100 frames
	for i := 1; i <= total; i++ {
		b.Publish(&aegisv1.TelemetryFrame{
			NodeId: "node-1",
			Seq:    uint64(i),
		})
	}

	// Must never block, and excess over cap=64 must be accounted in dropped counters.
	if got := slowSub.Dropped(); got != 36 {
		t.Fatalf("slowSub.Dropped() = %d, want 36", got)
	}
	if got := b.TotalDropped(); got != 36 {
		t.Fatalf("b.TotalDropped() = %d, want 36", got)
	}
	if got := b.TotalPublished(); got != total {
		t.Fatalf("b.TotalPublished() = %d, want %d", got, total)
	}

	// Node filter should isolate node-2 subscriber.
	if len(node2Sub.C()) != 0 {
		t.Fatalf("expected 0 frames for node-2 filter, got %d", len(node2Sub.C()))
	}

	snap := b.LatestSnapshot("node-1")
	if snap == nil || snap.Seq != total {
		t.Fatalf("LatestSnapshot(node-1) = %+v, want seq=%d", snap, total)
	}

	b.Publish(&aegisv1.TelemetryFrame{NodeId: "node-2", Seq: 7})
	if len(node2Sub.C()) != 1 {
		t.Fatalf("expected 1 frame on node2Sub, got %d", len(node2Sub.C()))
	}
	if len(b.AllSnapshots()) != 2 {
		t.Fatalf("AllSnapshots = %d, want 2", len(b.AllSnapshots()))
	}

	// Idempotent unsubscribe
	unsubSlow()
	unsubSlow()
	if b.SubscriberCount() != 1 {
		t.Fatalf("SubscriberCount after unsub = %d, want 1", b.SubscriberCount())
	}
}

func TestBrokerConcurrentPublishAndSubscribe(t *testing.T) {
	b := NewBroker()
	var wg sync.WaitGroup

	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				b.Publish(&aegisv1.TelemetryFrame{
					NodeId: "node-concurrent",
					Seq:    uint64(id*1000 + i),
				})
			}
		}(w)
	}

	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sub, unsub := b.Subscribe("")
			defer unsub()
			for i := 0; i < 50; i++ {
				select {
				case <-sub.C():
				default:
				}
				_ = b.LatestSnapshot("node-concurrent")
			}
		}()
	}

	wg.Wait()
	if b.TotalPublished() != 800 {
		t.Fatalf("TotalPublished = %d, want 800", b.TotalPublished())
	}
}
