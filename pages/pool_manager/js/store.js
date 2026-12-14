/**
 * Lightweight client state store with dirty-config tracking.
 */
export const store = {
  activeView: "overview",
  stats: null,
  hedging: null,
  config: {},
  draftConfig: null,
  availableProviders: [],
  apiServerStatus: { running: false, host: "0.0.0.0", port: 5120 },
  dirty: false,
  showAllHistoryNodes: false,
  selectedGroupFilter: "",
  analyticsRange: "today",
  observabilitySubtab: "logs",
  poolsSubtab: "members",
};

const listeners = new Set();

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify(event = "change") {
  listeners.forEach((fn) => {
    try { fn(event); } catch (err) { console.error(err); }
  });
}

function deepClone(obj) {
  try {
    return JSON.parse(JSON.stringify(obj || {}));
  } catch {
    return { ...(obj || {}) };
  }
}

export function setConfigLoaded(data) {
  store.config = deepClone(data?.config || {});
  store.draftConfig = deepClone(data?.config || {});
  store.availableProviders = Array.isArray(data?.available_providers) ? data.available_providers : [];
  store.apiServerStatus = data?.api_server_status || { running: false, host: "0.0.0.0", port: 5120 };
  store.dirty = false;
  updateDirtyBar();
  notify("config");
}

export function markDirty() {
  store.dirty = true;
  updateDirtyBar();
}

export function resetDraft() {
  store.draftConfig = deepClone(store.config);
  store.dirty = false;
  updateDirtyBar();
  notify("config");
}

export function updateDirtyBar() {
  const bar = document.getElementById("dirty-bar");
  if (!bar) return;
  bar.classList.toggle("visible", Boolean(store.dirty));
}
