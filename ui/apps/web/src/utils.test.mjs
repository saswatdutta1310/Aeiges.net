import assert from "node:assert/strict";
import test from "node:test";
import {
  formatBytes,
  formatRemainingTtl,
  validateChaosInputs,
  validateHostPort,
} from "./utils.js";

test("web app entrypoint and core components exist", async () => {
  const fs = await import("node:fs");
  const required = [
    "src/App.jsx",
    "src/main.jsx",
    "src/utils.js",
    "src/components/TopologyGraph.jsx",
    "src/components/TelemetryCharts.jsx",
    "src/components/ProcessTable.jsx",
    "src/components/FlowStream.jsx",
    "src/components/SandboxPanel.jsx",
  ];
  for (const file of required) {
    assert.equal(fs.existsSync(file), true, `missing ${file}`);
  }
});

test("web helpers format values and validate chaos/route inputs", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatRemainingTtl(1500), "2s");
  assert.equal(formatRemainingTtl(75_000), "1m 15s");

  assert.equal(validateHostPort("Listen address", "127.0.0.1:8088"), null);
  assert.match(validateHostPort("Listen address", "bad addr") ?? "", /spaces/i);
  assert.match(validateHostPort("Listen address", "127.0.0.1:99999") ?? "", /65535/);

  assert.equal(
    validateChaosInputs({
      latencyProb: 0.5,
      delayMs: 250,
      jitterMs: 25,
      dropProb: 0.1,
      httpProb: 0.25,
      httpStatus: 503,
      throttleBps: 65536,
    }),
    null,
  );
  assert.match(
    validateChaosInputs({
      latencyProb: 1.5,
      delayMs: 250,
      jitterMs: 0,
      dropProb: 0,
      httpProb: 0,
      httpStatus: 503,
      throttleBps: 0,
    }) ?? "",
    /between 0 and 1/i,
  );
  assert.match(
    validateChaosInputs({
      latencyProb: 0,
      delayMs: 0,
      jitterMs: 0,
      dropProb: 0,
      httpProb: 0.5,
      httpStatus: 999,
      throttleBps: 0,
    }) ?? "",
    /100 and 599/i,
  );
});
