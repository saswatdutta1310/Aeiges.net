import assert from "node:assert/strict";
import test from "node:test";

test("web app entrypoint and components exist", async () => {
  const fs = await import("node:fs");
  const required = [
    "src/App.jsx",
    "src/main.jsx",
    "src/utils.js",
    "src/components/HeroCanvas.jsx",
    "src/components/KineticMarquee.jsx",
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
