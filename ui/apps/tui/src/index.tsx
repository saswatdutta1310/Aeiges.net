#!/usr/bin/env node
import React from "react";
import { render } from "ink";
import { AegisProvider, WsFormat } from "@aegis/core";
import { App } from "./App.js";

function parseArgs(argv: string[]): {
  hubUrl: string;
  wsUrl?: string;
  nodeFilter?: string;
  authToken?: string;
  wsFormat: WsFormat;
} {
  let hubUrl = process.env.AEGIS_HUB_URL ?? "http://127.0.0.1:8080";
  let wsUrl = process.env.AEGIS_WS_URL;
  let nodeFilter = process.env.AEGIS_NODE_ID;
  let authToken = process.env.AEGIS_AUTH_TOKEN;
  let wsFormat: WsFormat = "protobuf";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--hub" || arg === "-H") && argv[i + 1]) {
      hubUrl = argv[++i]!;
    } else if (arg === "--ws" && argv[i + 1]) {
      wsUrl = argv[++i]!;
    } else if ((arg === "--node" || arg === "-n") && argv[i + 1]) {
      nodeFilter = argv[++i]!;
    } else if ((arg === "--token" || arg === "-t") && argv[i + 1]) {
      authToken = argv[++i]!;
    } else if (arg === "--json") {
      wsFormat = "json";
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: aegis-tui [options]
  --hub, -H <url>   Aegis Hub HTTP base URL (default: http://127.0.0.1:8080)
  --ws <url>        Explicit WebSocket URL override
  --node, -n <id>   Filter telemetry stream to a single node ID
  --token, -t <tok> Bearer/WS auth token (or set AEGIS_AUTH_TOKEN)
  --json            Use JSON WebSocket fallback (?format=json) instead of binary Protobuf`);
      process.exit(0);
    }
  }
  return { hubUrl, wsUrl, nodeFilter, authToken, wsFormat };
}

const cfg = parseArgs(process.argv.slice(2));

const { waitUntilExit } = render(
  <AegisProvider
    options={{
      hubUrl: cfg.hubUrl,
      wsUrl: cfg.wsUrl,
      nodeFilter: cfg.nodeFilter,
      authToken: cfg.authToken,
      wsFormat: cfg.wsFormat,
    }}
  >
    <App />
  </AegisProvider>,
);

waitUntilExit().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
