import React from "react";
import { createRoot } from "react-dom/client";
import { AegisProvider } from "@aegis/core";
import { App } from "./App";
import "./styles.css";

function deriveWsFromHttp(httpUrl) {
  try {
    const u = new URL(httpUrl, window.location.origin);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = `${u.pathname.replace(/\/+$/, "")}/ws`;
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProtocol}//${window.location.host}/ws`;
  }
}

function resolveEndpoints() {
  const params = new URLSearchParams(window.location.search);
  const queryHub = params.get("hub");
  const queryWs = params.get("ws");

  if (queryHub) {
    if (queryHub === "reset" || queryHub === "local") {
      window.localStorage.removeItem("aegis.hubUrl");
      window.localStorage.removeItem("aegis.wsUrl");
    } else {
      window.localStorage.setItem("aegis.hubUrl", queryHub);
      if (queryWs) {
        window.localStorage.setItem("aegis.wsUrl", queryWs);
      } else {
        window.localStorage.removeItem("aegis.wsUrl");
      }
    }
  }

  const storedHub = window.localStorage.getItem("aegis.hubUrl");
  const storedWs = window.localStorage.getItem("aegis.wsUrl");
  const runtimeCfg = window.__AEGIS_CONFIG__ ?? {};

  const hubUrl =
    (queryHub && queryHub !== "reset" && queryHub !== "local" ? queryHub : null) ??
    storedHub ??
    runtimeCfg.hubUrl ??
    import.meta.env.VITE_AEGIS_HUB_URL ??
    window.location.origin;

  const wsUrl =
    queryWs ??
    storedWs ??
    runtimeCfg.wsUrl ??
    import.meta.env.VITE_AEGIS_WS_URL ??
    deriveWsFromHttp(hubUrl);

  return { hubUrl, wsUrl };
}

const { hubUrl, wsUrl } = resolveEndpoints();

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root mount element");
}

createRoot(rootEl).render(
  <React.StrictMode>
    <AegisProvider
      options={{
        hubUrl,
        wsUrl,
        wsFormat: "protobuf",
      }}
    >
      <App />
    </AegisProvider>
  </React.StrictMode>,
);
