import assert from "node:assert/strict";
import test from "node:test";

test("web app entrypoint and components exist", async () => {
  const fs = await import("node:fs");
  const required = [
    "src/App.tsx",
    "src/main.tsx",
    "src/components/TopologyGraph.tsx",
    "src/components/TelemetryCharts.tsx",
    "src/components/ProcessTable.tsx",
    "src/components/FlowStream.tsx",
    "src/components/SandboxPanel.tsx",
  ];
  for (const file of required) {
    assert.equal(fs.existsSync(file), true, `missing ${file}`);
  }
});
