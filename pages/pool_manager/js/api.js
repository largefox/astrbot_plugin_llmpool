/**
 * Unified API adapter: works seamlessly inside AstrBotPluginPage bridge
 * or as a standalone HTTP dashboard (for future independent deployment).
 */
const DEFAULT_PLUGIN_NAME = "astrbot_plugin_llmpool";

function getBridge() {
  return window.AstrBotPluginPage || null;
}

function getStandaloneBase() {
  if (window.__LLM_POOL_API_BASE__) {
    return window.__LLM_POOL_API_BASE__.replace(/\/$/, "");
  }
  const match = window.location.pathname.match(/\/plugins\/([^/]+)\//);
  const pluginName = match ? decodeURIComponent(match[1]) : DEFAULT_PLUGIN_NAME;
  return `/api/v1/plugins/extensions/${encodeURIComponent(pluginName)}`;
}

export async function waitBridgeReady() {
  const bridge = getBridge();
  if (!bridge || typeof bridge.ready !== "function") return;
  try {
    await Promise.race([
      bridge.ready(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("bridge.ready timeout")), 3000)),
    ]);
  } catch (err) {
    console.warn("Bridge ready fallback:", err);
  }
}

export async function apiGet(endpoint, params = {}) {
  const bridge = getBridge();
  if (bridge && typeof bridge.apiGet === "function") {
    return await bridge.apiGet(endpoint, params);
  }
  const cleanParams = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== "") cleanParams[k] = String(v);
  }
  const qs = new URLSearchParams(cleanParams).toString();
  const url = `${getStandaloneBase()}/${endpoint}${qs ? "?" + qs : ""}`;
  const res = await fetch(url);
  const json = await res.json();
  if (json?.status === "error") throw new Error(json.message || "Request failed");
  return json?.data ?? json;
}

export async function apiPost(endpoint, body = {}) {
  const bridge = getBridge();
  if (bridge && typeof bridge.apiPost === "function") {
    return await bridge.apiPost(endpoint, body);
  }
  const url = `${getStandaloneBase()}/${endpoint}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (json?.status === "error") throw new Error(json.message || "Request failed");
  return json?.data ?? json;
}
