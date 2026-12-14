import { apiGet, apiPost } from "../api.js";
import { icon } from "../icons.js";
import { store } from "../store.js";
import { escapeHtml, fmtCooldown, fmtMs, fmtTime, openDrawer, showToast } from "../utils.js";

export async function loadOverview() {
  const container = document.getElementById("view-overview");
  if (!container) return;
  try {
    const [stats, hedging] = await Promise.all([
      apiGet("stats", { window_seconds: 86400 }),
      apiGet("stats/hedging", { window_seconds: 86400 }).catch(() => null),
    ]);
    store.stats = stats;
    store.hedging = hedging;
    renderOverview(container);
  } catch (err) {
    showToast(`加载总览数据失败：${err.message}`, "error");
  }
}

function getEnabledMemberMap() {
  const map = new Map();
  const members = store.config?.members || [];
  for (const m of members) {
    if (m && m.provider_id) {
      map.set(m.provider_id, m);
    }
  }
  return map;
}

function renderStatusBadge(st) {
  if (!st) return `<span class="badge badge-neutral"><span class="dot"></span>空闲</span>`;
  if (st.is_deep_sleep) return `<span class="badge badge-danger"><span class="dot"></span>深度休眠</span>`;
  if (st.is_open) return `<span class="badge badge-warning"><span class="dot"></span>冷却熔断</span>`;
  if (st.status === "HALF-OPEN") return `<span class="badge badge-purple"><span class="dot"></span>探活中</span>`;
  return `<span class="badge badge-success"><span class="dot"></span>健康</span>`;
}

export function renderOverview(container) {
  const stats = store.stats;
  if (!stats) return;

  const summary = stats.summary || {};
  const routing = stats.routing_status || {};
  const circuit = stats.circuit_status || {};
  const nodeStatsList = stats.nodes || [];
  const hedging = store.hedging || {};
  const selection = stats.pool_selection || {};

  const nodeStatsMap = new Map(nodeStatsList.map((n) => [n.node_id, n]));
  const memberMap = getEnabledMemberMap();
  const configuredMembers = store.config?.members || [];

  // Build per-group summary for topology
  const groupHealth = new Map();
  for (const m of configuredMembers) {
    if (m.enabled === false || !m.provider_id) continue;
    const groups = String(m.group_name || "default")
      .split(/[,;，；/|]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const st = circuit[m.provider_id];
    const ns = nodeStatsMap.get(m.provider_id);
    const isHealthy = !st || (!st.is_open && !st.is_deep_sleep);
    for (const g of groups.length ? groups : ["default"]) {
      if (!groupHealth.has(g)) {
        groupHealth.set(g, { total: 0, healthy: 0, active: 0, latSum: 0, latCnt: 0, reqs: 0 });
      }
      const gh = groupHealth.get(g);
      gh.total += 1;
      if (isHealthy) gh.healthy += 1;
      gh.active += Number(st?.active_requests || 0);
      if (ns?.avg_latency_ms > 0) {
        gh.latSum += ns.avg_latency_ms;
        gh.latCnt += 1;
      }
      gh.reqs += Number(ns?.total || 0);
    }
  }

  const mainChain = routing.configured_chain?.length
    ? routing.configured_chain
    : routing.active_chain || ["tier1"];
  const dedicatedPools = store.config?.dedicated_pools || [];
  const activeGroup = routing.active_group || mainChain[0] || "-";

  const promoBadge = routing.is_manual_override
    ? `<span class="badge badge-purple">手动锁定: ${escapeHtml(routing.manual_active_group)}</span>`
    : routing.is_promoted
      ? `<span class="badge badge-warning">拥堵提权中 → ${escapeHtml(activeGroup)}</span>`
      : `<span class="badge badge-success">自动调度中</span>`;

  const selectionWarn =
    !selection.is_chat_model && !selection.is_fallback_model
      ? `<div class="list-row" style="border-color:var(--warning);background:var(--warning-soft);color:var(--warning-text);">
          <span>${icon("alert")} 当前 AstrBot 尚未将 <strong>llm-pool</strong> 设为对话模型或回退模型，流量不会经过模型池。</span>
        </div>`
      : "";

  // Render topology cards
  const mainTopoHtml = mainChain
    .map((grp, idx) => {
      const gh = groupHealth.get(grp) || { total: 0, healthy: 0, active: 0, latSum: 0, latCnt: 0, reqs: 0 };
      const isAct = grp === activeGroup;
      const isFiltered = store.selectedGroupFilter === grp;
      const avgLat = gh.latCnt > 0 ? fmtMs(gh.latSum / gh.latCnt) : "-";
      const healthCls = gh.total === 0 ? "badge-neutral" : gh.healthy === 0 ? "badge-danger" : gh.healthy < gh.total ? "badge-warning" : "badge-success";
      const arrow = idx < mainChain.length - 1 ? `<div class="topo-arrow">${icon("arrowRight", 16)}</div>` : "";
      const actionBtn = isAct
        ? `<span class="badge badge-info">当前活跃</span>`
        : `<button class="btn btn-secondary btn-xs" data-switch-group="${escapeHtml(grp)}" ${gh.total === 0 ? "disabled title='该组暂无启用节点'" : ""}>设为活跃</button>`;
      return `
        <div class="topo-node ${isAct ? "active-tier" : ""}" style="${isFiltered ? "outline:2px solid var(--info);outline-offset:2px;" : ""}" data-filter-group="${escapeHtml(grp)}" title="点击筛选下方节点列表">
          <div class="topo-name">
            <span>${escapeHtml(grp)}</span>
            <span class="badge ${healthCls}">${gh.healthy}/${gh.total} 健康</span>
          </div>
          <div class="topo-metrics">
            <span>并发 <strong>${gh.active}</strong></span>
            <span>24h <strong>${gh.reqs}</strong></span>
            <span>均耗 <strong>${avgLat}</strong></span>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:2px;">
            <span class="field-hint">${isFiltered ? "已筛选该组" : "点击筛选节点"}</span>
            ${actionBtn}
          </div>
        </div>
        ${arrow}
      `;
    })
    .join("");

  const dedicatedTopoHtml = dedicatedPools.length
    ? `<div style="margin-top:12px;padding-top:12px;border-top:1px dashed var(--border-subtle);">
        <div class="field-hint" style="margin-bottom:8px;">专用隔离节点池（不参与主链向下击穿）</div>
        <div class="topo-row">
          ${dedicatedPools
            .map((dp) => {
              const grp = dp.group || dp.id;
              const gh = groupHealth.get(grp) || { total: 0, healthy: 0, active: 0, latSum: 0, latCnt: 0, reqs: 0 };
              const avgLat = gh.latCnt > 0 ? fmtMs(gh.latSum / gh.latCnt) : "-";
              return `
                <div class="topo-node dedicated-tier" data-filter-group="${escapeHtml(grp)}" title="点击筛选该专用池节点">
                  <div class="topo-name">
                    <span>${escapeHtml(grp)}</span>
                    <span class="badge badge-info">${escapeHtml(dp.model_name || dp.id)}</span>
                  </div>
                  <div class="topo-metrics">
                    <span>健康 <strong>${gh.healthy}/${gh.total}</strong></span>
                    <span>24h <strong>${gh.reqs}</strong></span>
                    <span>均耗 <strong>${avgLat}</strong></span>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>
      </div>`
    : "";

  // Build rows for node health table
  const allNodeIds = new Set();
  if (store.showAllHistoryNodes) {
    Object.keys(circuit).forEach((id) => allNodeIds.add(id));
    nodeStatsList.forEach((n) => allNodeIds.add(n.node_id));
    configuredMembers.forEach((m) => m.provider_id && allNodeIds.add(m.provider_id));
  } else {
    configuredMembers.forEach((m) => {
      if (m.enabled !== false && m.provider_id) allNodeIds.add(m.provider_id);
    });
    if (allNodeIds.size === 0) {
      nodeStatsList.forEach((n) => allNodeIds.add(n.node_id));
    }
  }

  const allGroups = Array.from(new Set([...mainChain, ...dedicatedPools.map((d) => d.group || d.id), ...groupHealth.keys()])).filter(Boolean);

  const rows = Array.from(allNodeIds)
    .map((pid) => {
      const m = memberMap.get(pid);
      const ns = nodeStatsMap.get(pid);
      const st = circuit[pid];
      const grp = m?.group_name || ns?.group_name || "default";
      const enabled = m ? m.enabled !== false : false;
      return { pid, m, ns, st, grp, enabled };
    })
    .filter((row) => {
      if (!store.selectedGroupFilter) return true;
      return row.grp
        .split(/[,;，；/|]+/)
        .map((s) => s.trim())
        .includes(store.selectedGroupFilter);
    })
    .sort((a, b) => (b.ns?.total || 0) - (a.ns?.total || 0));

  const availPct = Number(summary.availability_pct ?? 100);
  const availCls = availPct >= 95 ? "text-success" : availPct >= 85 ? "text-warning" : "text-danger";

  container.innerHTML = `
    ${selectionWarn}

    <section class="grid-4">
      <div class="card kpi-card">
        <div class="kpi-head"><span>24h 请求总量</span>${icon("activity")}</div>
        <div class="kpi-val">${summary.total_requests ?? 0}</div>
        <div class="kpi-meta">成功 ${summary.success_requests ?? 0} · 失败 ${summary.failed_requests ?? 0}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-head"><span>综合可用率</span>${icon("shield")}</div>
        <div class="kpi-val ${availCls}">${availPct}%</div>
        <div class="kpi-meta">近 24 小时滚动统计</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-head"><span>平均延迟 / TTFT</span>${icon("bolt")}</div>
        <div class="kpi-val text-brand">${fmtMs(summary.avg_latency_ms)}</div>
        <div class="kpi-meta">流式首字 TTFT: ${fmtMs(summary.avg_ttft_ms)}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-head"><span>延迟对冲赛马</span>${icon("barChart")}</div>
        <div class="kpi-val text-purple">${hedging.total_races ? `${hedging.overtake_rate}%` : "0 次"}</div>
        <div class="kpi-meta">触发 ${hedging.total_races || 0} 次 · 抢回 ${hedging.saved_seconds || 0}s</div>
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <div class="card-title">${icon("layers")} 梯队路由拓扑 ${promoBadge}</div>
          <div class="card-subtitle">点击任意梯队卡片筛选下方节点列表；点击卡片内「设为活跃」可临时锁定主链入口</div>
        </div>
        <div class="toolbar-group">
          ${
            routing.is_manual_override || routing.is_promoted
              ? `<button class="btn btn-secondary btn-sm" id="btn-ov-reset-auto">${icon("refresh", 13)} 恢复自动调度</button>`
              : ""
          }
        </div>
      </div>
      <div class="card-body">
        <div class="topo-row">${mainTopoHtml}</div>
        ${dedicatedTopoHtml}
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <div class="card-title">${icon("shield")} 节点健康矩阵 <span class="badge badge-neutral">${rows.length} 个节点</span></div>
        </div>
        <div class="toolbar-group">
          <select class="select" id="ov-group-filter" style="width:auto;min-width:140px;">
            <option value="">全部模型组</option>
            ${allGroups
              .map((g) => `<option value="${escapeHtml(g)}" ${store.selectedGroupFilter === g ? "selected" : ""}>${escapeHtml(g)}</option>`)
              .join("")}
          </select>
          <label class="switch" title="默认仅显示当前启用的池成员">
            <input type="checkbox" id="ov-show-all-nodes" ${store.showAllHistoryNodes ? "checked" : ""} />
            <span class="switch-track"></span>
            <span style="font-size:12px;color:var(--text-secondary);">含停用/历史</span>
          </label>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>节点 / Provider ID</th>
              <th>模型组</th>
              <th>状态</th>
              <th>冷却</th>
              <th>并发</th>
              <th>24h 请求</th>
              <th>可用率</th>
              <th>平均延迟</th>
              <th style="text-align:right;">操作</th>
            </tr>
          </thead>
          <tbody>
            ${
              rows.length === 0
                ? `<tr><td colspan="9"><div class="empty-state">暂无匹配节点，可在「模型池编排」中添加或启用成员</div></td></tr>`
                : rows
                    .map(({ pid, ns, st, grp, enabled }) => {
                      const avail = ns ? `${ns.availability_pct}%` : "-";
                      const aCls = !ns ? "text-muted" : ns.availability_pct >= 95 ? "text-success" : ns.availability_pct >= 80 ? "text-warning" : "text-danger";
                      const hasErr = Boolean(st?.last_error_msg || st?.trip_reason);
                      return `
                        <tr>
                          <td>
                            <div class="mono" style="font-weight:600;font-size:12.5px;">${escapeHtml(pid)}</div>
                            ${!enabled && store.showAllHistoryNodes ? `<span class="badge badge-neutral" style="margin-top:2px;">已停用</span>` : ""}
                          </td>
                          <td><span class="badge badge-info">${escapeHtml(grp)}</span></td>
                          <td>${renderStatusBadge(st)}</td>
                          <td class="mono text-muted">${fmtCooldown(st?.cooldown_remaining_seconds)}</td>
                          <td class="mono">${st?.active_requests || 0}</td>
                          <td class="mono">${ns?.total ?? 0}</td>
                          <td class="mono ${aCls}" style="font-weight:600;">${avail}</td>
                          <td class="mono">${fmtMs(ns?.avg_latency_ms || st?.ewma_latency_ms)}</td>
                          <td style="text-align:right;white-space:nowrap;">
                            ${hasErr ? `<button class="btn btn-ghost btn-xs" data-inspect-node="${escapeHtml(pid)}">诊断</button>` : ""}
                            <button class="btn btn-secondary btn-xs" data-reset-node="${escapeHtml(pid)}">重置</button>
                          </td>
                        </tr>
                      `;
                    })
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </section>
  `;

  // Bind events
  container.querySelectorAll("[data-switch-group]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const grp = btn.getAttribute("data-switch-group");
      if (!grp) return;
      btn.disabled = true;
      try {
        await apiPost("routing/set_active_group", { group_name: grp });
        showToast(`已切换活跃模型组为：${grp}`, "success");
        await loadOverview();
      } catch (err) {
        showToast(`切换失败：${err.message}`, "error");
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll("[data-filter-group]").forEach((el) => {
    el.addEventListener("click", () => {
      const grp = el.getAttribute("data-filter-group") || "";
      store.selectedGroupFilter = store.selectedGroupFilter === grp ? "" : grp;
      renderOverview(container);
    });
  });

  container.querySelector("#btn-ov-reset-auto")?.addEventListener("click", async () => {
    try {
      await apiPost("routing/set_active_group", { action: "reset" });
      showToast("已恢复自动调度与拥堵提权", "success");
      await loadOverview();
    } catch (err) {
      showToast(`重置失败：${err.message}`, "error");
    }
  });

  container.querySelector("#ov-group-filter")?.addEventListener("change", (e) => {
    store.selectedGroupFilter = e.target.value;
    renderOverview(container);
  });

  container.querySelector("#ov-show-all-nodes")?.addEventListener("change", (e) => {
    store.showAllHistoryNodes = e.target.checked;
    renderOverview(container);
  });

  container.querySelectorAll("[data-reset-node]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pid = btn.getAttribute("data-reset-node");
      try {
        await apiPost("circuit/reset", { node_id: pid });
        showToast(`已重置节点 ${pid} 的熔断与冷却状态`, "success");
        await loadOverview();
      } catch (err) {
        showToast(`重置失败：${err.message}`, "error");
      }
    });
  });

  container.querySelectorAll("[data-inspect-node]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-inspect-node");
      const st = circuit[pid] || {};
      openDrawer({
        title: `节点诊断 · ${pid}`,
        bodyHtml: `
          <div class="list-stack">
            <div class="list-row"><span class="text-muted">熔断状态</span>${renderStatusBadge(st)}</div>
            <div class="list-row"><span class="text-muted">累计成功 / 失败</span><span class="mono">${st.total_successes || 0} / ${st.total_failures || 0}</span></div>
            <div class="list-row"><span class="text-muted">EWMA 延迟 / TTFT</span><span class="mono">${fmtMs(st.ewma_latency_ms)} / ${fmtMs(st.ewma_ttft_ms)}</span></div>
            <div class="list-row"><span class="text-muted">最近报错时间</span><span class="mono">${fmtTime(st.last_error_time)}</span></div>
            <div class="list-row"><span class="text-muted">最近错误类别</span><span class="badge badge-warning">${escapeHtml(st.last_error_category || "-")}</span></div>
            ${st.trip_reason ? `<div class="list-row"><span class="text-muted">熔断归因</span><span>${escapeHtml(st.trip_reason)}</span></div>` : ""}
          </div>
          <div class="field">
            <div class="field-label">最近报错详情</div>
            <div class="code-block">${escapeHtml(st.last_error_msg || st.trip_error_msg || "无报错详情")}</div>
          </div>
        `,
        footerHtml: `<button class="btn btn-primary btn-sm" id="drw-reset-node">重置该节点熔断</button>`,
        onMount: (_body, footer) => {
          footer.querySelector("#drw-reset-node")?.addEventListener("click", async () => {
            await apiPost("circuit/reset", { node_id: pid });
            showToast(`已重置 ${pid}`, "success");
            document.getElementById("drawer-backdrop")?.classList.remove("open");
            await loadOverview();
          });
        },
      });
    });
  });
}
