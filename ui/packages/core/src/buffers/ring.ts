import type { TelemetryFrame } from "../gen/aegis/v1/telemetry.js";

/** Default 60 seconds @ 10Hz = 600 samples per metric series. */
export const DEFAULT_RING_CAPACITY = 600;

export interface RingStats {
  min: number;
  max: number;
  avg: number;
  last: number;
  count: number;
}

/**
 * Zero-GC fixed-capacity circular buffer backed by a pre-allocated Float64Array.
 * Never allocates on push().
 */
export class Float64RingBuffer {
  private readonly data: Float64Array;
  private readonly cap: number;
  private head = 0;
  private count = 0;

  constructor(capacity: number = DEFAULT_RING_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`Ring buffer capacity must be a positive integer, got ${capacity}`);
    }
    this.cap = capacity;
    this.data = new Float64Array(capacity);
  }

  get capacity(): number {
    return this.cap;
  }

  get length(): number {
    return this.count;
  }

  push(value: number): void {
    this.data[this.head] = value;
    this.head = (this.head + 1) % this.cap;
    if (this.count < this.cap) {
      this.count++;
    }
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
    this.data.fill(0);
  }

  /** Returns the oldest sample at logical index 0 up to length - 1. */
  get(index: number): number {
    if (index < 0 || index >= this.count) {
      return Number.NaN;
    }
    const start = this.count === this.cap ? this.head : 0;
    const physical = (start + index) % this.cap;
    return this.data[physical]!;
  }

  latest(): number | undefined {
    if (this.count === 0) {
      return undefined;
    }
    const idx = (this.head - 1 + this.cap) % this.cap;
    return this.data[idx];
  }

  /**
   * Copies chronological samples into a caller-owned Float64Array without allocating.
   * Returns the number of elements written.
   */
  copyTo(target: Float64Array): number {
    const n = Math.min(this.count, target.length);
    const startOffset = this.count - n;
    for (let i = 0; i < n; i++) {
      target[i] = this.get(startOffset + i);
    }
    return n;
  }

  /**
   * Returns the last `limit` samples as a regular number array (oldest to newest).
   */
  toArray(limit?: number): number[] {
    const n = limit === undefined ? this.count : Math.min(this.count, Math.max(0, limit));
    const out = new Array<number>(n);
    const startOffset = this.count - n;
    for (let i = 0; i < n; i++) {
      out[i] = this.get(startOffset + i);
    }
    return out;
  }

  stats(): RingStats {
    if (this.count === 0) {
      return { min: 0, max: 0, avg: 0, last: 0, count: 0 };
    }
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (let i = 0; i < this.count; i++) {
      const v = this.get(i);
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
    }
    return {
      min,
      max,
      avg: sum / this.count,
      last: this.latest() ?? 0,
      count: this.count,
    };
  }
}

/**
 * Per-node collection of pre-allocated Float64Array ring buffers (length 600)
 * for 10Hz telemetry charts and sparklines.
 */
export class TelemetryRingSet {
  readonly timestampsSec: Float64RingBuffer;
  readonly cpuPercent: Float64RingBuffer;
  readonly memUsedPercent: Float64RingBuffer;
  readonly memUsedBytes: Float64RingBuffer;
  readonly loadAvg1m: Float64RingBuffer;
  readonly psiCpuSome: Float64RingBuffer;
  readonly psiMemSome: Float64RingBuffer;
  readonly psiIoSome: Float64RingBuffer;
  readonly agentRssBytes: Float64RingBuffer;
  readonly collectionDurationUs: Float64RingBuffer;

  // Reusable scratch buffers for zero-GC chart reads (e.g. uPlot).
  private readonly scratchTime: Float64Array;
  private readonly scratchCpu: Float64Array;
  private readonly scratchMem: Float64Array;
  private readonly scratchPsi: Float64Array;

  constructor(capacity: number = DEFAULT_RING_CAPACITY) {
    this.timestampsSec = new Float64RingBuffer(capacity);
    this.cpuPercent = new Float64RingBuffer(capacity);
    this.memUsedPercent = new Float64RingBuffer(capacity);
    this.memUsedBytes = new Float64RingBuffer(capacity);
    this.loadAvg1m = new Float64RingBuffer(capacity);
    this.psiCpuSome = new Float64RingBuffer(capacity);
    this.psiMemSome = new Float64RingBuffer(capacity);
    this.psiIoSome = new Float64RingBuffer(capacity);
    this.agentRssBytes = new Float64RingBuffer(capacity);
    this.collectionDurationUs = new Float64RingBuffer(capacity);

    this.scratchTime = new Float64Array(capacity);
    this.scratchCpu = new Float64Array(capacity);
    this.scratchMem = new Float64Array(capacity);
    this.scratchPsi = new Float64Array(capacity);
  }

  pushFrame(frame: TelemetryFrame): void {
    const tsNs = Number(frame.timestampNs || "0");
    const tsSec = tsNs > 0 ? tsNs / 1e9 : Date.now() / 1e3;
    this.timestampsSec.push(tsSec);

    const host = frame.host;
    if (host) {
      this.cpuPercent.push(host.cpuUsagePercent ?? 0);
      const total = Number(host.memTotalBytes || "0");
      const avail = Number(host.memAvailableBytes || "0");
      const used = total >= avail ? total - avail : 0;
      const pct = total > 0 ? (used / total) * 100 : 0;
      this.memUsedBytes.push(used);
      this.memUsedPercent.push(pct);
      this.loadAvg1m.push(host.loadAvg1m ?? 0);
      this.psiCpuSome.push(host.psiCpu?.someAvg10 ?? 0);
      this.psiMemSome.push(host.psiMemory?.someAvg10 ?? 0);
      this.psiIoSome.push(host.psiIo?.someAvg10 ?? 0);
    } else {
      this.cpuPercent.push(0);
      this.memUsedBytes.push(0);
      this.memUsedPercent.push(0);
      this.loadAvg1m.push(0);
      this.psiCpuSome.push(0);
      this.psiMemSome.push(0);
      this.psiIoSome.push(0);
    }

    const health = frame.agentHealth;
    this.agentRssBytes.push(health ? Number(health.rssBytes || "0") : 0);
    this.collectionDurationUs.push(health ? Number(health.collectionDurationUs || "0") : 0);
  }

  /**
   * Returns slices over pre-allocated scratch Float64Arrays for uPlot.setData()
   * without allocating new TypedArrays per tick.
   */
  getChartSeries(): [Float64Array, Float64Array, Float64Array, Float64Array] {
    const n = this.timestampsSec.copyTo(this.scratchTime);
    this.cpuPercent.copyTo(this.scratchCpu);
    this.memUsedPercent.copyTo(this.scratchMem);
    this.psiCpuSome.copyTo(this.scratchPsi);
    return [
      this.scratchTime.subarray(0, n),
      this.scratchCpu.subarray(0, n),
      this.scratchMem.subarray(0, n),
      this.scratchPsi.subarray(0, n),
    ];
  }
}
