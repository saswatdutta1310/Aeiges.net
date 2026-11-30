import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const targets = [
  resolve("dist/gen/aegis/v1/control.js"),
  resolve("dist/gen/aegis/v1/control.d.ts"),
];

for (const file of targets) {
  const src = readFileSync(file, "utf8");
  const patched = src.replaceAll('from "./telemetry";', 'from "./telemetry.js";');
  if (patched !== src) {
    writeFileSync(file, patched, "utf8");
  }
}
