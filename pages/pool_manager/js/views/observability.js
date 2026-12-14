import { apiGet, apiPost } from "../api.js";
import { icon } from "../icons.js";
import { store } from "../store.js";
import { copyText, escapeHtml, fmtMs, fmtTime, showToast } from "../utils.js";

let logPage = 1;
let logStatus = "";
let logKeyword = "";
let logRows = [];
let selectedLogId = null;

let inspectorTimer = null;
let inspectorPaused = false;
let inspectorRecords = [];
let selectedInspectorId = null;
let inspectorKeyword = "";

export function stopInspectorPolling() {
  if (inspectorTimer) {
    clearInterval(inspectorTimer);
    inspectorTimer = null;
  }
}

export async function loadObservability() {
  const container = document.getElementById("view-observability");
  if (!container) return;

  container.innerHTML = `
    <div class="toolbar">
      <div class="segmented" id="obs-subtabs">
        <button class="seg-btn ${store.observabilitySubtab === "logs" ? "active" : ""}" data-sub="logs">调用流水</button>
        <button class="seg-btn ${store.observabilitySubtab === "inspector" ? "active" : ""}" data-sub="inspector">实时内容捕获 (Inspector)</button>
      </div>
      <div class="toolbar-group" id="obs-actions"></div>
    </div>
    <div id="obs-body"></div>
  `;

  container.querySelectorAll("#obs-subtabs .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.observabilitySubtab = btn.getAttribute("data-sub");
      if (store.observabilitySubtab !== "inspector") stopInspectorPolling();
      loadObservability();
    });
  });

  if (store.observabilitySubtab === "logs") {
    stopInspectorPolling();
    await loadLogsPane();
  } else {
    await startInspectorPane();
  }
}

async function loadLogsPane() {
  const actions = document.getElementById("obs-actions");
  const body = document.getElementById("obs-body");
  if (!actions || !body) return;

  actions.innerHTML = `
    <select class="select" id="obs-log-status" style="width:auto;">
      <option value="" ${logStatus === "" ? "selected" : ""}>全部状态</option>
      <option value="SUCCESS" ${logStatus === "SUCCESS" ? "selected" : ""}>成功 (SUCCESS)</option>
      <option value="FAILED" ${logStatus === "FAILED" ? "selected" : ""}>失败 (FAILED)</option>
    </select>
    <input class="input" id="obs-log-kw" placeholder="搜索节点或报错关键词..." value="${escapeHtml(logKeyword)}" style="width:220px;" />
    <button class="btn btn-secondary btn-sm" id="obs-log-search">查询</button>
  `;

  actions.querySelector("#obs-log-status").addEventListener("change", (e) => {
    logStatus = e.target.value;
    logPage = 1;
    fetchAndRenderLogs(body);
  });
  actions.querySelector("#obs-log-search").addEventListener("click", () => {
    logKeyword = actions.querySelector("#obs-log-kw").value.trim();
    logPage = 1;
    fetchAndRenderLogs(body);
  });
  actions.querySelector("#obs-log-kw").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      logKeyword = e.target.value.trim();
      logPage = 1;
      fetchAndRenderLogs(body);
    }
  });

  await fetchAndRenderLogs(body);
}

async function fetchAndRenderLogs(body) {
  try {
    const data = await apiGet("logs", {
      page: logPage,
      page_size: 40,
      status: logStatus || undefined,
      keyword: logKeyword || undefined,
    });
    logRows = data?.logs || [];
    const total = data?.total || 0;
    const totalPages = Math.max(1, data?.total_pages || 1);
    if (!selectedLogId && logRows.length) selectedLogId = logRows[0].id;
    const selected = logRows.find((r) => r.id === selectedLogId) || logRows[0] || null;

    body.innerHTML = `
      <div class="split-pane">
        <div class="card">
          <div class="card-header">
            <span class="card-title">请求记录 <span class="badge badge-neutral">${total}</span></span>
            <div class="toolbar-group">
              <button class="btn btn-secondary btn-xs" id="log-prev" ${logPage <= 1 ? "disabled" : ""}>上一页</button>
              <span class="mono field-hint">${logPage}/${totalPages}</span>
              <button class="btn btn-secondary btn-xs" id="log-next" ${logPage >= totalPages ? "disabled" : ""}>下一页</button>
            </div>
          </div>
          <div class="card-body obs-list" style="padding:10px;">
            ${
              logRows.length === 0
                ? `<div class="empty-state">暂无匹配日志</div>`
                : logRows
                    .map((r) => {
                      const ok = r.status === "SUCCESS";
                      return `
                        <div class="obs-item ${selected && selected.id === r.id ? "active" : ""}" data-log-id="${r.id}">
                          <div class="toolbar">
                            <span class="badge ${ok ? "badge-success" : "badge-danger"}">${ok ? "SUCCESS" : escapeHtml(r.error_type || "FAILED")}</span>
                            <span class="mono field-hint">${fmtTime(r.timestamp)}</span>
                          </div>
                          <div class="mono" style="font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(r.node_id)}</div>
                          <div class="field-hint">${escapeHtml(r.group_name)} · ${fmtMs(r.total_latency_ms)}${r.is_stream ? " · 流式" : ""}</div>
                        </div>
                      `;
                    })
                    .join("")
            }
          </div>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-title">请求明细</span></div>
          <div class="card-body">
            ${
              !selected
                ? `<div class="empty-state">选择左侧一条日志查看详情</div>`
                : `
                <div class="list-stack">
                  <div class="list-row"><span class="text-muted">节点 / Provider ID</span><strong class="mono">${escapeHtml(selected.node_id)}</strong></div>
                  <div class="list-row"><span class="text-muted">模型组 / 模型名</span><span class="mono">${escapeHtml(selected.group_name)} / ${escapeHtml(selected.model_name || "-")}</span></div>
                  <div class="list-row"><span class="text-muted">时间 / 模式</span><span class="mono">${fmtTime(selected.timestamp)} · ${selected.is_stream ? "Stream SSE" : "Non-Stream"}</span></div>
                  <div class="list-row"><span class="text-muted">总耗时 / TTFT</span><span class="mono">${fmtMs(selected.total_latency_ms)} / ${fmtMs(selected.ttft_ms)}</span></div>
                  <div class="list-row"><span class="text-muted">状态 / 错误分类</span><span class="badge ${selected.status === "SUCCESS" ? "badge-success" : "badge-danger"}">${escapeHtml(selected.error_type || selected.status)}</span></div>
                  ${
                    selected.error_msg
                      ? `<div class="field"><div class="field-label">错误信息</div><div class="code-block">${escapeHtml(selected.error_msg)}</div></div>`
                      : ""
                  }
                </div>
                `
            }
          </div>
        </div>
      </div>
    `;

    body.querySelector("#log-prev")?.addEventListener("click", () => {
      if (logPage > 1) { logPage -= 1; fetchAndRenderLogs(body); }
    });
    body.querySelector("#log-next")?.addEventListener("click", () => {
      if (logPage < totalPages) { logPage += 1; fetchAndRenderLogs(body); }
    });
    body.querySelectorAll("[data-log-id]").forEach((el) => {
      el.addEventListener("click", () => {
        selectedLogId = Number(el.getAttribute("data-log-id"));
        fetchAndRenderLogs(body);
      });
    });
  } catch (err) {
    showToast(`查询日志失败：${err.message}`, "error");
  }
}

async function startInspectorPane() {
  const actions = document.getElementById("obs-actions");
  const body = document.getElementById("obs-body");
  if (!actions || !body) return;

  actions.innerHTML = `
    <span class="badge badge-success" id="insp-lease-badge"><span class="dot"></span>捕获中（离开即零开销停止）</span>
    <input class="input" id="insp-kw" placeholder="过滤 Prompt / 节点..." value="${escapeHtml(inspectorKeyword)}" style="width:190px;" />
    <button class="btn btn-secondary btn-sm" id="insp-toggle-pause">${inspectorPaused ? "继续捕获" : "暂停"}</button>
    <button class="btn btn-danger-soft btn-sm" id="insp-clear">${icon("trash", 12)} 清空</button>
  `;

  actions.querySelector("#insp-kw").addEventListener("input", (e) => {
    inspectorKeyword = e.target.value.trim().toLowerCase();
    renderInspectorPane(body);
  });
  actions.querySelector("#insp-toggle-pause").addEventListener("click", async () => {
    inspectorPaused = !inspectorPaused;
    await apiPost("inspector/heartbeat", { paused: inspectorPaused }).catch(() => {});
    startInspectorPane();
  });
  actions.querySelector("#insp-clear").addEventListener("click", async () => {
    await apiPost("inspector/clear", {});
    inspectorRecords = [];
    selectedInspectorId = null;
    renderInspectorPane(body);
    showToast("已清空实时捕获记录", "success");
  });

  await pollInspector(body);
  stopInspectorPolling();
  inspectorTimer = setInterval(() => {
    if (store.activeView === "observability" && store.observabilitySubtab === "inspector") {
      pollInspector(body);
    } else {
      stopInspectorPolling();
    }
  }, 3000);
}

async function pollInspector(body) {
  try {
    await apiPost("inspector/heartbeat", { paused: inspectorPaused });
    const res = await apiGet("inspector/records", { limit: 80 });
    inspectorRecords = res?.records || [];
    const badge = document.getElementById("insp-lease-badge");
    if (badge) {
      badge.className = inspectorPaused ? "badge badge-warning" : "badge badge-success";
      badge.innerHTML = inspectorPaused ? `<span class="dot"></span>已暂停` : `<span class="dot"></span>捕获中 (${inspectorRecords.length})`;
    }
    renderInspectorPane(body);
  } catch (err) {
    console.warn("Inspector poll error:", err);
  }
}

function renderInspectorPane(body) {
  const filtered = inspectorRecords
    .filter((r) => {
      if (!inspectorKeyword) return true;
      return (
        String(r.prompt || "").toLowerCase().includes(inspectorKeyword) ||
        String(r.hit_node || "").toLowerCase().includes(inspectorKeyword) ||
        String(r.response_text || "").toLowerCase().includes(inspectorKeyword)
      );
    })
    .slice()
    .reverse();

  const selected = filtered.find((r) => r.id === selectedInspectorId) || filtered[0] || null;
  if (selected) selectedInspectorId = selected.id;

  body.innerHTML = `
    <div class="split-pane">
      <div class="card">
        <div class="card-header"><span class="card-title">实时请求流 (${filtered.length})</span></div>
        <div class="card-body obs-list" style="padding:10px;">
          ${
            filtered.length === 0
              ? `<div class="empty-state">保持此页面打开并向 Bot 发送消息即可实时捕获 Prompt 与回复</div>`
              : filtered
                  .map((r) => {
                    const ok = r.status === "SUCCESS";
                    const snippet = String(r.prompt || "[多轮上下文]").slice(0, 72);
                    return `
                      <div class="obs-item ${selected && selected.id === r.id ? "active" : ""}" data-insp-id="${r.id}">
                        <div class="toolbar">
                          <span class="badge ${ok ? "badge-success" : "badge-danger"}">${ok ? "OK" : "FAIL"}</span>
                          <span class="mono field-hint">${fmtMs(r.total_latency_ms)}</span>
                        </div>
                        <div class="mono" style="font-size:12px;font-weight:600;">${escapeHtml(r.hit_node || "-")}</div>
                        <div class="field-hint" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(snippet)}</div>
                      </div>
                    `;
                  })
                  .join("")
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">抓包详情</span>
          ${selected ? `<button class="btn btn-ghost btn-xs" id="btn-copy-insp">${icon("copy", 12)} 复制 JSON</button>` : ""}
        </div>
        <div class="card-body">
          ${
            !selected
              ? `<div class="empty-state">选择左侧一条抓包记录查看完整 Prompt / Context / 回复</div>`
              : `
              <div class="list-stack">
                <div class="list-row">
                  <span class="mono"><strong>${escapeHtml(selected.hit_node || "-")}</strong> (${escapeHtml(selected.group_name || "-")})</span>
                  <span class="mono field-hint">${fmtMs(selected.total_latency_ms)}${selected.ttft_ms ? ` · TTFT ${fmtMs(selected.ttft_ms)}` : ""}</span>
                </div>
                ${selected.system_prompt ? `<div class="field"><div class="field-label">System Prompt</div><div class="code-block">${escapeHtml(selected.system_prompt)}</div></div>` : ""}
                ${selected.prompt ? `<div class="field"><div class="field-label">User Prompt</div><div class="code-block">${escapeHtml(selected.prompt)}</div></div>` : ""}
                ${
                  selected.contexts?.length
                    ? `<div class="field"><div class="field-label">多轮上下文 (${selected.contexts.length} 条)</div><div class="code-block">${escapeHtml(JSON.stringify(selected.contexts, null, 2))}</div></div>`
                    : ""
                }
                ${
                  selected.tool_calls?.length
                    ? `<div class="field"><div class="field-label">Tool Calls</div><div class="code-block">${escapeHtml(JSON.stringify(selected.tool_calls, null, 2))}</div></div>`
                    : ""
                }
                <div class="field">
                  <div class="field-label">${selected.status === "SUCCESS" ? "模型回复" : "错误信息"}</div>
                  <div class="code-block">${escapeHtml(selected.response_text || selected.error_msg || "(空)")}</div>
                </div>
              </div>
              `
          }
        </div>
      </div>
    </div>
  `;

  body.querySelectorAll("[data-insp-id]").forEach((el) => {
    el.addEventListener("click", () => {
      selectedInspectorId = Number(el.getAttribute("data-insp-id"));
      renderInspectorPane(body);
    });
  });
  body.querySelector("#btn-copy-insp")?.addEventListener("click", () => {
    if (selected) copyText(JSON.stringify(selected, null, 2));
  });
}
