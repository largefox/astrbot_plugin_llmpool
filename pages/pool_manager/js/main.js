import { apiPost, waitBridgeReady } from "./api.js";
import { icon } from "./icons.js";
import { resetDraft, store } from "./store.js";
import { closeDrawer, showToast } from "./utils.js";
import { loadAnalytics } from "./views/analytics.js";
import { loadObservability, stopInspectorPolling } from "./views/observability.js";
import { loadOverview } from "./views/overview.js";
import { loadPoolsConfig, renderPools, saveDraftConfig } from "./views/pools.js";
import { loadSystem } from "./views/system.js";

function safeStorageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, val) {
  try {
    window.localStorage.setItem(key, val);
  } catch {
    // Sandboxed iframe without allow-same-origin blocks localStorage; ignore safely.
  }
}

function initTheme() {
  const hostTheme = document.documentElement.getAttribute("data-theme");
  const saved = safeStorageGet("llmpool_theme");
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
  const theme = saved || hostTheme || (prefersDark ? "dark" : "light");
  applyTheme(theme, false);
}

function applyTheme(theme, persist = true) {
  document.documentElement.setAttribute("data-theme", theme);
  if (persist) safeStorageSet("llmpool_theme", theme);
  const btn = document.getElementById("btn-theme-toggle");
  if (btn) btn.innerHTML = icon(theme === "dark" ? "sun" : "moon", 15);
}

async function switchView(viewName) {
  store.activeView = viewName;
  if (viewName !== "observability") stopInspectorPolling();

  document.querySelectorAll(".primary-nav .nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-view") === viewName);
  });
  document.querySelectorAll(".view-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `view-${viewName}`);
  });

  if (viewName === "overview") await loadOverview();
  else if (viewName === "analytics") await loadAnalytics();
  else if (viewName === "pools") renderPools();
  else if (viewName === "observability") await loadObservability();
  else if (viewName === "system") await loadSystem();
}

async function refreshActiveView() {
  if (store.activeView === "overview") {
    await loadPoolsConfig();
    await loadOverview();
  } else if (store.activeView === "analytics") {
    await loadAnalytics();
  } else if (store.activeView === "pools") {
    await loadPoolsConfig();
  } else if (store.activeView === "observability") {
    await loadObservability();
  } else if (store.activeView === "system") {
    await loadSystem();
  }
}

function bindGlobalControls() {
  document.querySelectorAll(".primary-nav .nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.getAttribute("data-view")));
  });

  document.getElementById("btn-theme-toggle")?.addEventListener("click", () => {
    const curr = document.documentElement.getAttribute("data-theme") || "light";
    applyTheme(curr === "dark" ? "light" : "dark");
  });

  document.getElementById("btn-refresh-all")?.addEventListener("click", async () => {
    await refreshActiveView();
    showToast("数据已刷新", "success");
  });

  document.getElementById("btn-reset-all-cb")?.addEventListener("click", async () => {
    try {
      await apiPost("circuit/reset", {});
      showToast("已重置全部节点熔断状态", "success");
      await loadOverview();
    } catch (err) {
      showToast(`重置失败：${err.message}`, "error");
    }
  });

  document.getElementById("btn-drawer-close")?.addEventListener("click", closeDrawer);
  document.getElementById("drawer-backdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "drawer-backdrop") closeDrawer();
  });

  document.getElementById("btn-dirty-discard")?.addEventListener("click", () => {
    resetDraft();
    renderPools();
    showToast("已撤销未保存更改", "info");
  });

  document.getElementById("btn-dirty-save")?.addEventListener("click", async () => {
    await saveDraftConfig();
    await loadOverview();
  });
}

async function bootstrap() {
  initTheme();
  bindGlobalControls();
  const ov = document.getElementById("view-overview");
  if (ov) {
    ov.innerHTML = `<div class="card"><div class="empty-state">正在连接模型池并加载运行数据...</div></div>`;
  }
  try {
    await waitBridgeReady();
    await loadPoolsConfig();
    await loadOverview();
  } catch (err) {
    console.error("Bootstrap error:", err);
    if (ov) {
      ov.innerHTML = `<div class="card"><div class="empty-state text-danger">初始化失败：${String(err?.message || err)}</div></div>`;
    }
  }
}

bootstrap();
