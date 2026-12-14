import { apiGet } from "../api.js";
import { icon } from "../icons.js";
import { store } from "../store.js";
import { escapeHtml, fmtMs, getRangeWindowSeconds, round1, showToast } from "../utils.js";

export async function loadAnalytics() {
  const container = document.getElementById("view-analytics");
  if (!container) return;
  const winSec = getRangeWindowSeconds(store.analyticsRange);
  try {
    const [cost, hourly, heatmap, errors, hedging] = await Promise.all([
      apiGet("stats/cost_analysis", { window_seconds: winSec }),
      apiGet("hourly", { days: 7 }),
      apiGet("stats/heatmap", { days: 7 }),
      apiGet("stats/error_attribution", { window_seconds: winSec }),
      apiGet("stats/hedging", { window_seconds: winSec }),
    ]);
    renderAnalytics(container, { cost, hourly, heatmap, errors, hedging });
  } catch (err) {
    showToast(`加载分析数据失败：${err.message}`, "error");
  }
}

function renderFunnel(tiers) {
  if (!tiers || tiers.length === 0) {
    return `<div class="empty-state" style="padding:18px;">当前时段暂无流量记录</div>`;
  }
  const total = tiers.reduce((s, t) => s + (t.count || 0), 0);
  const segs = tiers
    .map((t) => {
      const pct = total > 0 ? round1(((t.count || 0) / total) * 100) : 0;
      if (pct <= 0) return "";
      return `<div class="funnel-seg ${t.cls || "seg-fallback"}" style="width:${pct}%" title="${escapeHtml(t.name)}: ${t.count} 次 (${pct}%)"></div>`;
    })
    .join("");
  const legends = tiers
    .map((t) => {
      const pct = total > 0 ? round1(((t.count || 0) / total) * 100) : 0;
      return `<span class="legend-item"><span class="legend-swatch ${t.cls || "seg-fallback"}"></span>${escapeHtml(t.name)} <strong class="mono">${t.count || 0}</strong> (${pct}%)</span>`;
    })
    .join("");
  return `<div class="funnel-bar">${segs}</div><div class="legend-row">${legends}</div>`;
}

function renderAnalytics(container, { cost, hourly, heatmap, errors, hedging }) {
  const c = cost || {};
  const allTiers = c.funnel_tiers || [];
  const mainTiers = allTiers.filter((t) => t.role !== "dedicated");
  const dedicatedTiers = allTiers.filter((t) => t.role === "dedicated");
  const primaryRate = c.primary_rate ?? c.free_rate ?? 0;
  const leakageRate = c.leakage_rate ?? 0;
  const bufferReqs = c.buffer_requests ?? (c.fallback_requests || 0);
  const dedicatedReqs = c.dedicated_requests ?? c.relay_requests ?? 0;

  const profile = hourly?.profile || [];
  const maxHourly = Math.max(1, ...profile.map((h) => Number(h.total || 0)));

  const hmMatrix = heatmap?.matrix || [];
  const errCats = errors?.categories || [];
  const contributors = c.top_contributors || [];
  const culprits = c.leakage_culprits || [];
  const insights = c.insights || [];
  const hedgeEvents = hedging?.recent_events || [];

  container.innerHTML = `
    <div class="toolbar">
      <div class="card-title">${icon("barChart")} 效能与梯队下渗分析</div>
      <div class="segmented" id="analytics-range-bar">
        ${[
          ["today", "今日"],
          ["24h", "近 24 小时"],
          ["week", "近 7 天"],
        ]
          .map(([k, lbl]) => `<button class="seg-btn ${store.analyticsRange === k ? "active" : ""}" data-range="${k}">${lbl}</button>`)
          .join("")}
      </div>
    </div>

    <section class="grid-4">
      <div class="card kpi-card">
        <div class="kpi-head"><span>主力梯队承接率</span></div>
        <div class="kpi-val text-success">${primaryRate}%</div>
        <div class="kpi-meta">${escapeHtml(c.primary_label || "主力层")} · ${c.primary_requests ?? c.free_requests ?? 0} 次</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-head"><span>末级保底击穿率</span></div>
        <div class="kpi-val ${leakageRate > 15 ? "text-danger" : "text-brand"}">${leakageRate}%</div>
        <div class="kpi-meta">${escapeHtml(c.terminal_label || "保底层")} · ${c.terminal_requests ?? c.official_requests ?? 0} 次</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-head"><span>中转后备承接量</span></div>
        <div class="kpi-val">${bufferReqs}</div>
        <div class="kpi-meta">缓冲梯队承接请求</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-head"><span>专用池承接量</span></div>
        <div class="kpi-val text-warning">${dedicatedReqs}</div>
        <div class="kpi-meta">独立于主链梯队</div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-header"><div class="card-title">主链梯队吸收漏斗</div></div>
        <div class="card-body">${renderFunnel(mainTiers)}</div>
      </div>
      <div class="card">
        <div class="card-header"><div class="card-title">专用节点池吞吐分布</div></div>
        <div class="card-body">${renderFunnel(dedicatedTiers)}</div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-header">
          <div class="card-title">24 小时时段可用性与流量画像</div>
          <span class="badge badge-neutral">近 7 天聚合</span>
        </div>
        <div class="card-body">
          <div class="bar-chart">
            ${profile
              .map((h) => {
                const tot = Number(h.total || 0);
                const pct = Math.max(4, Math.round((tot / maxHourly) * 100));
                const avail = Number(h.availability_pct ?? 100);
                const color = avail >= 95 ? "var(--success)" : avail >= 80 ? "var(--warning)" : "var(--danger)";
                return `
                  <div class="bar-col" title="${String(h.hour).padStart(2, "0")}:00 | 请求 ${tot} | 可用率 ${avail}% | 均耗 ${fmtMs(h.avg_latency_ms)}">
                    <div class="bar-stack" style="height:${tot > 0 ? pct : 3}%;background:${tot > 0 ? color : "var(--bg-hover)"};"></div>
                    <span class="bar-lbl">${h.hour % 3 === 0 ? String(h.hour).padStart(2, "0") : ""}</span>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title">7×24 全周流量热力图</div>
          <span class="badge badge-info">高峰 ${escapeHtml(heatmap?.peak_weekday || "-")} ${escapeHtml(heatmap?.peak_hour || "")}</span>
        </div>
        <div class="card-body">
          <div class="hm-grid">
            ${hmMatrix
              .map(
                (row) => `
              <div class="hm-row">
                <span class="hm-day">${escapeHtml(row.weekday_label)}</span>
                ${(row.hours || [])
                  .map((cell) => {
                    const lv = cell.intensity <= 0 ? 0 : cell.intensity < 0.25 ? 1 : cell.intensity < 0.5 ? 2 : cell.intensity < 0.75 ? 3 : 4;
                    return `<span class="hm-cell ${lv ? "hm-l" + lv : ""}" title="${escapeHtml(row.weekday_label)} ${String(cell.hour).padStart(2, "0")}:00 | ${cell.requests} 次 | 失败率 ${cell.fail_rate}% | 均耗 ${fmtMs(cell.avg_latency_ms)}"></span>`;
                  })
                  .join("")}
              </div>
            `
              )
              .join("")}
          </div>
        </div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-header">
          <div class="card-title">故障与熔断根因分布</div>
          <span class="badge badge-neutral">共 ${errors?.total_errors || 0} 次失败</span>
        </div>
        <div class="card-body list-stack">
          ${
            errCats.length === 0
              ? `<div class="empty-state" style="padding:16px;">该时段零故障</div>`
              : errCats
                  .map(
                    (ec) => `
                <div class="list-row">
                  <span>${escapeHtml(ec.name || ec.error_type)}</span>
                  <span class="mono"><strong>${ec.count}</strong> 次 (${ec.percentage}%)</span>
                </div>
              `
                  )
                  .join("")
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title">延迟对冲赛马明细</div>
          <span class="badge badge-purple">超车率 ${hedging?.overtake_rate || 0}% · 省 ${hedging?.saved_seconds || 0}s</span>
        </div>
        <div class="card-body list-stack">
          ${
            hedgeEvents.length === 0
              ? `<div class="empty-state" style="padding:16px;">暂无赛马竞速记录</div>`
              : hedgeEvents
                  .slice(0, 6)
                  .map(
                    (ev) => `
                <div class="list-row">
                  <div class="mono" style="font-size:12px;overflow:hidden;text-overflow:ellipsis;">
                    <strong>${escapeHtml(ev.primary_node)}</strong> vs ${escapeHtml(ev.sibling_node)}
                  </div>
                  <span class="badge ${ev.sibling_won ? "badge-success" : "badge-info"}">
                    ${ev.sibling_won ? `备选胜出 (-${ev.saved_seconds}s)` : "主节点胜出"}
                  </span>
                </div>
              `
                  )
                  .join("")
          }
        </div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-header"><div class="card-title">节点 ROI 排行（主力功臣 / 下渗损耗）</div></div>
        <div class="card-body grid-2" style="gap:12px;">
          <div class="list-stack">
            <div class="field-label text-success">省钱主力 TOP 5</div>
            ${
              contributors.length === 0
                ? `<div class="field-hint">暂无数据</div>`
                : contributors
                    .slice(0, 5)
                    .map(
                      (n) => `<div class="list-row"><span class="mono" style="font-size:12px;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(n.node_id)}</span><strong class="mono text-success">${n.success || n.total || 0}</strong></div>`
                    )
                    .join("")
            }
          </div>
          <div class="list-stack">
            <div class="field-label text-danger">下渗/高失败节点 TOP 5</div>
            ${
              culprits.length === 0
                ? `<div class="field-hint">暂无数据</div>`
                : culprits
                    .slice(0, 5)
                    .map(
                      (n) => `<div class="list-row"><span class="mono" style="font-size:12px;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(n.node_id)}</span><strong class="mono text-danger">${n.failed || n.total || 0}</strong></div>`
                    )
                    .join("")
            }
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header"><div class="card-title">智能诊断建议</div></div>
        <div class="card-body list-stack">
          ${
            insights.length === 0
              ? `<div class="empty-state" style="padding:16px;">当前调度与梯队健康，无异常建议</div>`
              : insights
                  .map((ins) => {
                    if (typeof ins === "string") {
                      return `<div class="list-row">${escapeHtml(ins)}</div>`;
                    }
                    const tone = ins.type === "success" ? "var(--success)" : ins.type === "warning" ? "var(--warning)" : ins.type === "danger" ? "var(--danger)" : "var(--info)";
                    const badgeCls = ins.type === "success" ? "badge-success" : ins.type === "warning" ? "badge-warning" : ins.type === "danger" ? "badge-danger" : "badge-info";
                    const title = ins.title || ins.text || ins.message || "诊断提示";
                    const desc = ins.desc || ins.detail || "";
                    return `
                      <div class="list-row" style="flex-direction:column;align-items:flex-start;gap:4px;border-left:3px solid ${tone};">
                        <div style="display:flex;align-items:center;gap:8px;">
                          <span class="badge ${badgeCls}">${escapeHtml(ins.type || "info")}</span>
                          <strong>${escapeHtml(title)}</strong>
                        </div>
                        ${desc ? `<div class="field-hint" style="font-size:12.5px;color:var(--text-secondary);">${escapeHtml(desc)}</div>` : ""}
                      </div>
                    `;
                  })
                  .join("")
          }
        </div>
      </div>
    </section>
  `;

  container.querySelectorAll("#analytics-range-bar .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.analyticsRange = btn.getAttribute("data-range") || "today";
      loadAnalytics();
    });
  });
}
