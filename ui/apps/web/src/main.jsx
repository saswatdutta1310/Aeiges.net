import React from "react";
import { createRoot } from "react-dom/client";
import { AegisProvider } from "@aegis/core";
import { App } from "./App";
import "./styles.css";

function safeStorageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage errors in private/restricted contexts
  }
}

function safeStorageRemove(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore storage errors in private/restricted contexts
  }
}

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

function resolveRuntimeConfig() {
  const params = new URLSearchParams(window.location.search);
  const queryHub = params.get("hub");
  const queryWs = params.get("ws");
  const queryDemo = params.get("demo");

  if (queryHub) {
    if (queryHub === "reset" || queryHub === "local") {
      safeStorageRemove("aegis.hubUrl");
      safeStorageRemove("aegis.wsUrl");
    } else {
      safeStorageSet("aegis.hubUrl", queryHub);
      if (queryWs) {
        safeStorageSet("aegis.wsUrl", queryWs);
      } else {
        safeStorageRemove("aegis.wsUrl");
      }
    }
  }

  const storedHub = safeStorageGet("aegis.hubUrl");
  const storedWs = safeStorageGet("aegis.wsUrl");
  const storedToken = safeStorageGet("aegis.authToken");
  const runtimeCfg = window.__AEGIS_CONFIG__ ?? {};

  const envDemo =
    import.meta.env.VITE_AEGIS_DEMO === "1" || import.meta.env.VITE_AEGIS_DEMO === "true";

  let demo = envDemo;
  if (queryDemo === "1" || queryDemo === "true") {
    demo = true;
  } else if (queryDemo === "0" || queryDemo === "false") {
    demo = false;
  } else if (queryHub && queryHub !== "reset" && queryHub !== "local") {
    demo = false;
  }

  const envHubUrl = (import.meta.env.VITE_AEGIS_HUB_URL || "").trim();
  const envWsUrl = (import.meta.env.VITE_AEGIS_WS_URL || "").trim();
  const envToken = (import.meta.env.VITE_AEGIS_AUTH_TOKEN || "").trim();

  const hubUrl =
    (queryHub && queryHub !== "reset" && queryHub !== "local" ? queryHub : null) ??
    (storedHub || null) ??
    (runtimeCfg.hubUrl || null) ??
    (envHubUrl || null) ??
    window.location.origin;

  const wsUrl =
    (queryWs || null) ??
    (storedWs || null) ??
    (runtimeCfg.wsUrl || null) ??
    (envWsUrl || null) ??
    deriveWsFromHttp(hubUrl);

  const authToken =
    storedToken ??
    runtimeCfg.authToken ??
    envToken ??
    "";

  return { hubUrl, wsUrl, authToken, demo };
}

const { hubUrl, wsUrl, authToken, demo } = resolveRuntimeConfig();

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
        authToken,
        wsFormat: "protobuf",
        demo,
      }}
    >
      <App />
    </AegisProvider>
  </React.StrictMode>,
);
