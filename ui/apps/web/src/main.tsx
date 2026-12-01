import React from "react";
import { createRoot } from "react-dom/client";
import { AegisProvider } from "@aegis/core";
import { App } from "./App";
import "./styles.css";

const origin = window.location.origin;
const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
const defaultHubUrl = import.meta.env.VITE_AEGIS_HUB_URL ?? origin;
const defaultWsUrl = import.meta.env.VITE_AEGIS_WS_URL ?? `${wsProtocol}//${window.location.host}/ws`;

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root mount element");
}

createRoot(rootEl).render(
  <React.StrictMode>
    <AegisProvider
      options={{
        hubUrl: defaultHubUrl,
        wsUrl: defaultWsUrl,
        wsFormat: "protobuf",
      }}
    >
      <App />
    </AegisProvider>
  </React.StrictMode>,
);
