import { apiGet, apiPost } from "../api.js";
import { icon } from "../icons.js";
import { markDirty, setConfigLoaded, store } from "../store.js";
import { closeDrawer, copyText, escapeHtml, openDrawer, showToast } from "../utils.js";

let memberSearch = "";

export async function loadPoolsConfig() {
  try {
    const data = await apiGet("config/get");
    setConfigLoaded(data);
    renderPools();
  } catch (err) {
    showToast(`加载模型池配置失败：${err.message}`, "error");
  }
}

export async function saveDraftConfig() {
  if (!store.draftConfig) return;
  const saveBtn = document.getElementById("btn-dirty-save");
  if (saveBtn) saveBtn.disabled = true;
  try {
    await apiPost("config/save", store.draftConfig);
    showToast("配置已保存并热生效", "success");
    const fresh = await apiGet("config/get");
    setConfigLoaded(fresh);
    renderPools();
  } catch (err) {
    showToast(`保存失败：${err.message}`, "error");
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

function getDraft() {
  if (!store.draftConfig) store.draftConfig = {};
  return store.draftConfig;
}

function normalizeFallbacksList(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const out = [];
    for (const [src, tgts] of Object.entries(raw)) {
      for (const tgt of Array.isArray(tgts) ? tgts : [tgts]) {
        if (src && tgt) out.push({ __template_key: "fallback_rule", source_group: src, target_group: tgt });
      }
    }
    return out;
  }
  return [];
}

function normalizeAliasList(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    return Object.entries(raw).map(([k, v]) => ({
      __template_key: "alias_rule",
      alias_name: k,
      target_group: v,
    }));
  }
  return [];
}

export function renderPools() {
  const container = document.getElementById("view-pools");
  if (!container) return;
  const cfg = getDraft();
  const members = Array.isArray(cfg.members) ? cfg.members : [];
  const enabledCount = members.filter((m) => m.enabled !== false).length;

  container.innerHTML = `
    <div class="toolbar">
      <div class="segmented" id="pools-subtabs">
        <button class="seg-btn ${store.poolsSubtab === "members" ? "active" : ""}" data-sub="members">成员与梯队 (${enabledCount}/${members.length})</button>
        <button class="seg-btn ${store.poolsSubtab === "strategy" ? "active" : ""}" data-sub="strategy">调度与容错策略</button>
        <button class="seg-btn ${store.poolsSubtab === "dedicated" ? "active" : ""}" data-sub="dedicated">专用池与外部 API</button>
      </div>
      <div class="toolbar-group">
        ${
          store.poolsSubtab === "members"
            ? `
            <button class="btn btn-secondary btn-sm" id="btn-import-providers">${icon("download", 13)} 一键导入 Provider</button>
            <button class="btn btn-primary btn-sm" id="btn-add-member">${icon("plus", 13)} 添加成员</button>
            `
            : ""
        }
      </div>
    </div>
    <div id="pools-sub-body"></div>
  `;

  container.querySelectorAll("#pools-subtabs .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      store.poolsSubtab = btn.getAttribute("data-sub");
      renderPools();
    });
  });

  container.querySelector("#btn-import-providers")?.addEventListener("click", async () => {
    try {
      const res = await apiPost("config/import_providers", {});
      showToast(res.message || "导入完成", res.ok ? "success" : "info");
      await loadPoolsConfig();
    } catch (err) {
      showToast(`导入失败：${err.message}`, "error");
    }
  });

  container.querySelector("#btn-add-member")?.addEventListener("click", () => openMemberDrawer(-1));

  const body = container.querySelector("#pools-sub-body");
  if (store.poolsSubtab === "members") renderMembersSubtab(body);
  else if (store.poolsSubtab === "strategy") renderStrategySubtab(body);
  else renderDedicatedSubtab(body);
}

function renderMembersSubtab(root) {
  const cfg = getDraft();
  const members = Array.isArray(cfg.members) ? cfg.members : [];
  const q = memberSearch.trim().toLowerCase();

  // Group by primary group_name
  const grouped = new Map();
  members.forEach((m, idx) => {
    const pid = String(m.provider_id || "");
    const grp = String(m.group_name || "default").trim() || "default";
    if (q && !pid.toLowerCase().includes(q) && !grp.toLowerCase().includes(q)) return;
    if (!grouped.has(grp)) grouped.set(grp, []);
    grouped.get(grp).push({ m, idx });
  });

  root.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div class="card-title">${icon("layers")} 池成员按梯队分组</div>
        <div class="toolbar-group">
          <input class="input" id="member-search-input" placeholder="搜索 Provider ID 或分组..." value="${escapeHtml(memberSearch)}" style="width:240px;" />
        </div>
      </div>
      <div class="card-body list-stack">
        ${
          grouped.size === 0
            ? `<div class="empty-state">暂无匹配成员，点击右上角「添加成员」或「一键导入 Provider」开始配置</div>`
            : Array.from(grouped.entries())
                .map(([grp, items]) => {
                  const en = items.filter((x) => x.m.enabled !== false).length;
                  return `
                    <div class="group-block">
                      <div class="group-block-head">
                        <div style="display:flex;align-items:center;gap:8px;">
                          <strong>${escapeHtml(grp)}</strong>
                          <span class="badge badge-info">${en}/${items.length} 启用</span>
                        </div>
                      </div>
                      <div>
                        ${items
                          .map(({ m, idx }) => {
                            const isEnabled = m.enabled !== false;
                            return `
                              <div class="member-row ${isEnabled ? "" : "is-disabled"}">
                                <div style="display:flex;align-items:center;gap:12px;min-width:0;">
                                  <label class="switch">
                                    <input type="checkbox" data-toggle-member="${idx}" ${isEnabled ? "checked" : ""} />
                                    <span class="switch-track"></span>
                                  </label>
                                  <div style="min-width:0;">
                                    <div class="mono" style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(m.provider_id)}</div>
                                    <div class="field-hint" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:2px;">
                                      <span>权重 ${m.weight ?? 1}</span>
                                      <span>并发 ${m.max_parallel_requests ?? 6}</span>
                                      <span>RPM ${m.rpm ?? 90}</span>
                                      ${m.supports_vision === false ? `<span class="badge badge-neutral">纯文本</span>` : `<span class="badge badge-success">多模态</span>`}
                                      ${m.aggressive_mode ? `<span class="badge badge-purple">激进抢跑</span>` : ""}
                                      ${Number(m.timeout_seconds) > 0 ? `<span>超时 ${m.timeout_seconds}s</span>` : ""}
                                    </div>
                                  </div>
                                </div>
                                <div class="toolbar-group">
                                  <button class="btn btn-secondary btn-xs" data-edit-member="${idx}">${icon("edit", 12)} 编辑</button>
                                  <button class="btn btn-danger-soft btn-xs" data-del-member="${idx}">${icon("trash", 12)}</button>
                                </div>
                              </div>
                            `;
                          })
                          .join("")}
                      </div>
                    </div>
                  `;
                })
                .join("")
        }
      </div>
    </div>
  `;

  root.querySelector("#member-search-input")?.addEventListener("input", (e) => {
    memberSearch = e.target.value;
    renderMembersSubtab(root);
  });

  root.querySelectorAll("[data-toggle-member]").forEach((cb) => {
    cb.addEventListener("change", (e) => {
      const idx = Number(cb.getAttribute("data-toggle-member"));
      if (cfg.members?.[idx]) {
        cfg.members[idx].enabled = e.target.checked;
        markDirty();
        renderPools();
      }
    });
  });

  root.querySelectorAll("[data-edit-member]").forEach((btn) => {
    btn.addEventListener("click", () => openMemberDrawer(Number(btn.getAttribute("data-edit-member"))));
  });

  root.querySelectorAll("[data-del-member]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-del-member"));
      cfg.members.splice(idx, 1);
      markDirty();
      renderPools();
    });
  });
}

function openMemberDrawer(index) {
  const cfg = getDraft();
  if (!Array.isArray(cfg.members)) cfg.members = [];
  const isNew = index < 0;
  const m = isNew
    ? {
        __template_key: "provider",
        provider_id: "",
        group_name: "tier1",
        enabled: true,
        weight: 1,
        max_parallel_requests: 6,
        rpm: 90,
        supports_vision: true,
        aggressive_mode: false,
        timeout_seconds: 0,
        cooldown_seconds: 0,
        max_context_tokens: 0,
      }
    : { ...cfg.members[index] };

  const datalistOpts = store.availableProviders
    .map((p) => `<option value="${escapeHtml(p.provider_id)}">${escapeHtml(p.model || p.type || "")}</option>`)
    .join("");

  openDrawer({
    title: isNew ? "添加模型池成员" : `编辑成员 · ${m.provider_id}`,
    bodyHtml: `
      <div class="field">
        <label class="field-label">Provider ID</label>
        <input class="input mono" id="drw-pid" list="avail-providers-dl" value="${escapeHtml(m.provider_id)}" placeholder="例如: deepseek/deepseek-chat" />
        <datalist id="avail-providers-dl">${datalistOpts}</datalist>
      </div>
      <div class="field">
        <label class="field-label">所属模型组 (group_name)</label>
        <input class="input" id="drw-group" value="${escapeHtml(m.group_name || "tier1")}" placeholder="如 tier1 或 tier1, light_llm_pool" />
        <span class="field-hint">支持逗号分隔加入多个分组</span>
      </div>
      <div class="grid-3">
        <div class="field">
          <label class="field-label">权重</label>
          <input class="input mono" type="number" min="1" id="drw-weight" value="${m.weight ?? 1}" />
        </div>
        <div class="field">
          <label class="field-label">最大并发</label>
          <input class="input mono" type="number" min="1" id="drw-parallel" value="${m.max_parallel_requests ?? 6}" />
        </div>
        <div class="field">
          <label class="field-label">RPM 上限</label>
          <input class="input mono" type="number" min="1" id="drw-rpm" value="${m.rpm ?? 90}" />
        </div>
      </div>
      <div class="grid-3">
        <div class="field">
          <label class="field-label">单节点超时 (秒)</label>
          <input class="input mono" type="number" min="0" step="1" id="drw-timeout" value="${m.timeout_seconds ?? 0}" />
          <span class="field-hint">0 = 跟随全局</span>
        </div>
        <div class="field">
          <label class="field-label">自定义冷却 (秒)</label>
          <input class="input mono" type="number" min="0" step="5" id="drw-cooldown" value="${m.cooldown_seconds ?? 0}" />
          <span class="field-hint">0 = 跟随全局</span>
        </div>
        <div class="field">
          <label class="field-label">上下文上限 (Tokens)</label>
          <input class="input mono" type="number" min="0" step="1024" id="drw-max-ctx" value="${m.max_context_tokens ?? 0}" />
          <span class="field-hint">0 = 自动/不限</span>
        </div>
      </div>
      <div class="list-stack" style="margin-top:4px;">
        <label class="switch">
          <input type="checkbox" id="drw-enabled" ${m.enabled !== false ? "checked" : ""} />
          <span class="switch-track"></span>
          <span>启用此成员</span>
        </label>
        <label class="switch">
          <input type="checkbox" id="drw-vision" ${m.supports_vision !== false ? "checked" : ""} />
          <span class="switch-track"></span>
          <span>支持图片多模态输入 (Vision)</span>
        </label>
        <label class="switch">
          <input type="checkbox" id="drw-aggressive" ${m.aggressive_mode ? "checked" : ""} />
          <span class="switch-track"></span>
          <span>激进抢跑模式（优先派发、宽松复活、不进深度休眠）</span>
        </label>
      </div>
    `,
    footerHtml: `
      <button class="btn btn-secondary btn-sm" id="drw-cancel">取消</button>
      <button class="btn btn-primary btn-sm" id="drw-apply">确认更新</button>
    `,
    onMount: (body, footer) => {
      footer.querySelector("#drw-cancel")?.addEventListener("click", closeDrawer);
      footer.querySelector("#drw-apply")?.addEventListener("click", () => {
        const pid = body.querySelector("#drw-pid").value.trim();
        if (!pid) {
          showToast("请填写 Provider ID", "warning");
          return;
        }
        const updated = {
          ...m,
          __template_key: "provider",
          provider_id: pid,
          group_name: body.querySelector("#drw-group").value.trim() || "tier1",
          weight: Math.max(1, parseInt(body.querySelector("#drw-weight").value, 10) || 1),
          max_parallel_requests: Math.max(1, parseInt(body.querySelector("#drw-parallel").value, 10) || 6),
          rpm: Math.max(1, parseInt(body.querySelector("#drw-rpm").value, 10) || 90),
          timeout_seconds: Math.max(0, parseFloat(body.querySelector("#drw-timeout").value) || 0),
          cooldown_seconds: Math.max(0, parseFloat(body.querySelector("#drw-cooldown").value) || 0),
          max_context_tokens: Math.max(0, parseInt(body.querySelector("#drw-max-ctx").value, 10) || 0),
          enabled: body.querySelector("#drw-enabled").checked,
          supports_vision: body.querySelector("#drw-vision").checked,
          aggressive_mode: body.querySelector("#drw-aggressive").checked,
        };
        if (isNew) cfg.members.push(updated);
        else cfg.members[index] = updated;
        markDirty();
        closeDrawer();
        renderPools();
      });
    },
  });
}

function renderStrategySubtab(root) {
  const cfg = getDraft();
  const fallbacks = normalizeFallbacksList(cfg.fallbacks);
  const aliases = normalizeAliasList(cfg.model_group_alias);
  cfg.fallbacks = fallbacks;
  cfg.model_group_alias = aliases;

  const reqTimeout = Number(cfg.request_timeout_seconds ?? 50);
  const streamTimeout = Number(cfg.stream_timeout ?? 26);
  const hedgeDelay = Number(cfg.hedging_delay_seconds ?? 14);
  const hedgeWarn =
    cfg.enable_hedging && hedgeDelay >= Math.min(30, reqTimeout)
      ? `<div class="field-warn">对冲阈值 (${hedgeDelay}s) ≥ 非流式硬上限 (${Math.min(30, reqTimeout)}s)，建议设为 10~14s。</div>`
      : cfg.enable_hedging && hedgeDelay >= streamTimeout
        ? `<div class="field-warn">对冲阈值 (${hedgeDelay}s) ≥ 流式首包超时 (${streamTimeout}s)，流式赛马将无法触发。</div>`
        : "";
  const reqTimeoutWarn =
    reqTimeout > 30
      ? `<div class="field-warn">当前内核单次非流式超时存在 30s 硬上限保护，超出 30s 的值实际按 30s 执行。</div>`
      : "";

  root.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-header"><div class="card-title">${icon("activity")} 调度与超时控制</div></div>
        <div class="card-body list-stack">
          <div class="field">
            <label class="field-label">调度策略</label>
            <select class="select" data-cfg="strategy">
              ${[
                ["usage-based-routing-v2", "usage-based-routing-v2（综合负载/延迟/可用率/RPM）"],
                ["least_busy", "least_busy（最低并发优先）"],
                ["latency_based", "latency_based（最低延迟优先）"],
                ["weighted_random", "weighted_random（按权重随机）"],
                ["round_robin", "round_robin（顺次轮询）"],
                ["ordered_failover", "ordered_failover（严格按序回退）"],
              ]
                .map(([v, lbl]) => `<option value="${v}" ${(cfg.strategy || "usage-based-routing-v2") === v ? "selected" : ""}>${lbl}</option>`)
                .join("")}
            </select>
          </div>
          <div class="grid-2">
            <div class="field">
              <label class="field-label">组内最大尝试数</label>
              <input class="input mono" type="number" min="1" data-cfg-num="max_attempts" value="${cfg.max_attempts ?? 5}" />
            </div>
            <div class="field">
              <label class="field-label">全局超时预算 (秒)</label>
              <input class="input mono" type="number" min="5" data-cfg-float="global_timeout_seconds" value="${cfg.global_timeout_seconds ?? 60}" />
            </div>
          </div>
          <div class="grid-3">
            <div class="field">
              <label class="field-label">非流式超时 (s)</label>
              <input class="input mono" type="number" min="5" data-cfg-num="request_timeout_seconds" value="${reqTimeout}" />
              ${reqTimeoutWarn}
            </div>
            <div class="field">
              <label class="field-label">流式首包 (s)</label>
              <input class="input mono" type="number" min="3" data-cfg-num="stream_timeout" value="${streamTimeout}" />
            </div>
            <div class="field">
              <label class="field-label">断流停滞 (s)</label>
              <input class="input mono" type="number" min="2" data-cfg-num="chunk_stall_timeout" value="${cfg.chunk_stall_timeout ?? 10}" />
            </div>
          </div>
          <div class="grid-2">
            <label class="switch"><input type="checkbox" data-cfg-bool="failover" ${cfg.failover !== false ? "checked" : ""} /><span class="switch-track"></span><span>开启失败自动切换</span></label>
            <label class="switch"><input type="checkbox" data-cfg-bool="enable_weighted_failover" ${cfg.enable_weighted_failover ? "checked" : ""} /><span class="switch-track"></span><span>组内加权重试</span></label>
            <label class="switch"><input type="checkbox" data-cfg-bool="suppress_error_raise" ${cfg.suppress_error_raise !== false ? "checked" : ""} /><span class="switch-track"></span><span>全失败静默吞错</span></label>
            <label class="switch"><input type="checkbox" data-cfg-bool="verbose_logging" ${cfg.verbose_logging ? "checked" : ""} /><span class="switch-track"></span><span>详细调度日志</span></label>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header"><div class="card-title">${icon("shield")} 熔断、对冲与提权</div></div>
        <div class="card-body list-stack">
          <div class="grid-3">
            <div class="field">
              <label class="field-label">常规冷却 (s)</label>
              <input class="input mono" type="number" min="15" data-cfg-num="cooldown_seconds" value="${cfg.cooldown_seconds ?? 1800}" />
            </div>
            <div class="field">
              <label class="field-label">429 冷却 (s)</label>
              <input class="input mono" type="number" min="10" data-cfg-float="ratelimit_cooldown_seconds" value="${cfg.ratelimit_cooldown_seconds ?? 120}" />
            </div>
            <div class="field">
              <label class="field-label">每日解冻小时</label>
              <input class="input mono" type="number" min="0" max="23" data-cfg-num="daily_reset_hour" value="${cfg.daily_reset_hour ?? 2}" />
            </div>
          </div>
          <div class="grid-2">
            <div class="field">
              <label class="field-label">对冲触发阈值 (s)</label>
              <input class="input mono" type="number" min="0.5" step="0.5" data-cfg-float="hedging_delay_seconds" value="${hedgeDelay}" />
              ${hedgeWarn}
            </div>
            <div class="field">
              <label class="field-label">拥堵延迟阈值 (s)</label>
              <input class="input mono" type="number" min="5" step="1" data-cfg-float="congestion_latency_threshold" value="${cfg.congestion_latency_threshold ?? 40}" />
            </div>
          </div>
          <div class="grid-2">
            <label class="switch"><input type="checkbox" data-cfg-bool="enable_hedging" ${cfg.enable_hedging ? "checked" : ""} /><span class="switch-track"></span><span>延迟对冲赛马 (Hedging)</span></label>
            <label class="switch"><input type="checkbox" data-cfg-bool="enable_dynamic_hedging" ${cfg.enable_dynamic_hedging !== false ? "checked" : ""} /><span class="switch-track"></span><span>分组自适应对冲阈值</span></label>
            <label class="switch"><input type="checkbox" data-cfg-bool="enable_congestion_promotion" ${cfg.enable_congestion_promotion ? "checked" : ""} /><span class="switch-track"></span><span>拥堵自动提权</span></label>
            <label class="switch"><input type="checkbox" data-cfg-bool="enable_deep_sleep" ${cfg.enable_deep_sleep !== false ? "checked" : ""} /><span class="switch-track"></span><span>死节点/欠费深度休眠</span></label>
            <label class="switch"><input type="checkbox" data-cfg-bool="enable_hard_concurrency_cap" ${cfg.enable_hard_concurrency_cap ? "checked" : ""} /><span class="switch-track"></span><span>满载硬准入溢流 (Hard Cap)</span></label>
          </div>
          <div class="grid-4">
            <div class="field"><label class="field-label">429 容忍</label><input class="input mono" type="number" min="0" data-cfg-num="ratelimit_allowed_fails" value="${cfg.ratelimit_allowed_fails ?? 0}" /></div>
            <div class="field"><label class="field-label">超时容忍</label><input class="input mono" type="number" min="0" data-cfg-num="timeout_allowed_fails" value="${cfg.timeout_allowed_fails ?? 2}" /></div>
            <div class="field"><label class="field-label">400 容忍</label><input class="input mono" type="number" min="0" data-cfg-num="badrequest_allowed_fails" value="${cfg.badrequest_allowed_fails ?? 2}" /></div>
            <div class="field"><label class="field-label">激进容忍</label><input class="input mono" type="number" min="1" data-cfg-num="aggressive_allowed_fails" value="${cfg.aggressive_allowed_fails ?? 5}" /></div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title">${icon("arrowRight")} 跨组回退链 (Fallbacks)</div>
          <button class="btn btn-secondary btn-xs" id="btn-add-fb">${icon("plus", 12)} 添加规则</button>
        </div>
        <div class="card-body list-stack">
          ${
            fallbacks.length === 0
              ? `<div class="empty-state">暂无回退链规则</div>`
              : fallbacks
                  .map(
                    (fb, idx) => `
                <div class="toolbar">
                  <input class="input" style="flex:1;" data-fb-src="${idx}" value="${escapeHtml(fb.source_group || "")}" placeholder="源分组 (如 tier1)" />
                  <span class="text-muted">${icon("arrowRight", 14)}</span>
                  <input class="input" style="flex:1;" data-fb-tgt="${idx}" value="${escapeHtml(fb.target_group || "")}" placeholder="目标分组 (如 tier2)" />
                  <button class="btn btn-danger-soft btn-xs" data-del-fb="${idx}">${icon("trash", 12)}</button>
                </div>
              `
                  )
                  .join("")
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title">${icon("layers")} 模型组别名映射 (Alias)</div>
          <button class="btn btn-secondary btn-xs" id="btn-add-alias">${icon("plus", 12)} 添加别名</button>
        </div>
        <div class="card-body list-stack">
          ${
            aliases.length === 0
              ? `<div class="empty-state">暂无别名映射</div>`
              : aliases
                  .map(
                    (al, idx) => `
                <div class="toolbar">
                  <input class="input" style="flex:1;" data-al-name="${idx}" value="${escapeHtml(al.alias_name || "")}" placeholder="请求别名 (如 deepseek-chat)" />
                  <span class="text-muted">${icon("arrowRight", 14)}</span>
                  <input class="input" style="flex:1;" data-al-tgt="${idx}" value="${escapeHtml(al.target_group || "")}" placeholder="目标分组 (如 tier1)" />
                  <button class="btn btn-danger-soft btn-xs" data-del-al="${idx}">${icon("trash", 12)}</button>
                </div>
              `
                  )
                  .join("")
          }
        </div>
      </div>
    </div>
  `;

  root.querySelectorAll("[data-cfg]").forEach((el) => {
    el.addEventListener("change", () => {
      cfg[el.getAttribute("data-cfg")] = el.value;
      markDirty();
    });
  });
  root.querySelectorAll("[data-cfg-num]").forEach((el) => {
    el.addEventListener("change", () => {
      cfg[el.getAttribute("data-cfg-num")] = parseInt(el.value, 10) || 0;
      markDirty();
      renderStrategySubtab(root);
    });
  });
  root.querySelectorAll("[data-cfg-float]").forEach((el) => {
    el.addEventListener("change", () => {
      cfg[el.getAttribute("data-cfg-float")] = parseFloat(el.value) || 0;
      markDirty();
      renderStrategySubtab(root);
    });
  });
  root.querySelectorAll("[data-cfg-bool]").forEach((el) => {
    el.addEventListener("change", () => {
      cfg[el.getAttribute("data-cfg-bool")] = el.checked;
      markDirty();
      renderStrategySubtab(root);
    });
  });

  root.querySelector("#btn-add-fb")?.addEventListener("click", () => {
    cfg.fallbacks.push({ __template_key: "fallback_rule", source_group: "", target_group: "" });
    markDirty();
    renderStrategySubtab(root);
  });
  root.querySelectorAll("[data-fb-src]").forEach((el) => {
    el.addEventListener("input", () => {
      cfg.fallbacks[Number(el.getAttribute("data-fb-src"))].source_group = el.value.trim();
      markDirty();
    });
  });
  root.querySelectorAll("[data-fb-tgt]").forEach((el) => {
    el.addEventListener("input", () => {
      cfg.fallbacks[Number(el.getAttribute("data-fb-tgt"))].target_group = el.value.trim();
      markDirty();
    });
  });
  root.querySelectorAll("[data-del-fb]").forEach((btn) => {
    btn.addEventListener("click", () => {
      cfg.fallbacks.splice(Number(btn.getAttribute("data-del-fb")), 1);
      markDirty();
      renderStrategySubtab(root);
    });
  });

  root.querySelector("#btn-add-alias")?.addEventListener("click", () => {
    cfg.model_group_alias.push({ __template_key: "alias_rule", alias_name: "", target_group: "" });
    markDirty();
    renderStrategySubtab(root);
  });
  root.querySelectorAll("[data-al-name]").forEach((el) => {
    el.addEventListener("input", () => {
      cfg.model_group_alias[Number(el.getAttribute("data-al-name"))].alias_name = el.value.trim();
      markDirty();
    });
  });
  root.querySelectorAll("[data-al-tgt]").forEach((el) => {
    el.addEventListener("input", () => {
      cfg.model_group_alias[Number(el.getAttribute("data-al-tgt"))].target_group = el.value.trim();
      markDirty();
    });
  });
  root.querySelectorAll("[data-del-al]").forEach((btn) => {
    btn.addEventListener("click", () => {
      cfg.model_group_alias.splice(Number(btn.getAttribute("data-del-al")), 1);
      markDirty();
      renderStrategySubtab(root);
    });
  });
}

function renderDedicatedSubtab(root) {
  const cfg = getDraft();
  if (!Array.isArray(cfg.dedicated_pools)) cfg.dedicated_pools = [];
  const pools = cfg.dedicated_pools;
  const srv = store.apiServerStatus || {};
  const port = cfg.api_server_port || 5120;
  const key = cfg.api_server_key || "";
  const curlSnippet = `curl http://127.0.0.1:${port}/v1/chat/completions \\
  -H "Content-Type: application/json" \\${key ? `\n  -H "Authorization: Bearer ${key}" \\` : ""}
  -d '{"model":"llm-pool","messages":[{"role":"user","content":"Hello"}]}'`;

  root.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <div class="card-title">${icon("layers")} 专用节点池 (${pools.length})</div>
          <button class="btn btn-primary btn-xs" id="btn-add-dp">${icon("plus", 12)} 新增专用池</button>
        </div>
        <div class="card-body list-stack">
          ${
            pools.length === 0
              ? `<div class="empty-state">暂无专用节点池，可用于轻量判定、意图识别等独立场景</div>`
              : pools
                  .map(
                    (dp, idx) => `
                <div class="group-block" style="padding:12px;">
                  <div class="toolbar" style="margin-bottom:8px;">
                    <strong class="mono">${escapeHtml(dp.id || "未命名")}</strong>
                    <button class="btn btn-danger-soft btn-xs" data-del-dp="${idx}">${icon("trash", 12)}</button>
                  </div>
                  <div class="grid-3">
                    <div class="field"><label class="field-label">Provider ID</label><input class="input mono" data-dp-field="id" data-dp-idx="${idx}" value="${escapeHtml(dp.id || "")}" /></div>
                    <div class="field"><label class="field-label">分组名</label><input class="input mono" data-dp-field="group" data-dp-idx="${idx}" value="${escapeHtml(dp.group || "")}" /></div>
                    <div class="field"><label class="field-label">虚拟模型名</label><input class="input mono" data-dp-field="model_name" data-dp-idx="${idx}" value="${escapeHtml(dp.model_name || "")}" /></div>
                  </div>
                  <div style="margin-top:8px;">
                    <label class="switch">
                      <input type="checkbox" data-dp-strict="${idx}" ${dp.strict_group ? "checked" : ""} />
                      <span class="switch-track"></span>
                      <span style="font-size:12px;">严格组隔离（不跨组回退）</span>
                    </label>
                  </div>
                </div>
              `
                  )
                  .join("")
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title">${icon("bolt")} 对外 OpenAI 兼容服务</div>
          <span class="badge ${srv.running ? "badge-success" : "badge-neutral"}"><span class="dot"></span>${srv.running ? `运行中 :${srv.port}` : "未启动"}</span>
        </div>
        <div class="card-body list-stack">
          <label class="switch">
            <input type="checkbox" id="dp-api-enabled" ${cfg.api_server_enabled ? "checked" : ""} />
            <span class="switch-track"></span>
            <span>开启外部 OpenAI 兼容 HTTP 服务</span>
          </label>
          <div class="grid-2">
            <div class="field"><label class="field-label">监听地址</label><input class="input mono" id="dp-api-host" value="${escapeHtml(cfg.api_server_host || "0.0.0.0")}" /></div>
            <div class="field"><label class="field-label">监听端口</label><input class="input mono" type="number" id="dp-api-port" value="${port}" /></div>
          </div>
          <div class="field">
            <label class="field-label">认证密钥 (API Key，留空则免密)</label>
            <input class="input mono" id="dp-api-key" value="${escapeHtml(key)}" placeholder="sk-..." />
          </div>
          <div class="field">
            <div class="field-label">
              <span>快速接入示例</span>
              <button class="btn btn-ghost btn-xs" id="btn-copy-curl">${icon("copy", 12)} 复制 curl</button>
            </div>
            <div class="code-block">${escapeHtml(curlSnippet)}</div>
          </div>
        </div>
      </div>
    </div>
  `;

  root.querySelector("#btn-add-dp")?.addEventListener("click", () => {
    cfg.dedicated_pools.push({
      __template_key: "pool",
      id: `pool_${cfg.dedicated_pools.length + 1}`,
      group: `pool_${cfg.dedicated_pools.length + 1}`,
      model_name: `pool-${cfg.dedicated_pools.length + 1}-router`,
      strict_group: true,
      strategy: "",
      max_attempts: 0,
      request_timeout_seconds: 0,
      stream_timeout: 0,
    });
    markDirty();
    renderDedicatedSubtab(root);
  });

  root.querySelectorAll("[data-del-dp]").forEach((btn) => {
    btn.addEventListener("click", () => {
      cfg.dedicated_pools.splice(Number(btn.getAttribute("data-del-dp")), 1);
      markDirty();
      renderDedicatedSubtab(root);
    });
  });

  root.querySelectorAll("[data-dp-field]").forEach((el) => {
    el.addEventListener("input", () => {
      const idx = Number(el.getAttribute("data-dp-idx"));
      const field = el.getAttribute("data-dp-field");
      cfg.dedicated_pools[idx][field] = el.value.trim();
      markDirty();
    });
  });

  root.querySelectorAll("[data-dp-strict]").forEach((el) => {
    el.addEventListener("change", () => {
      cfg.dedicated_pools[Number(el.getAttribute("data-dp-strict"))].strict_group = el.checked;
      markDirty();
    });
  });

  root.querySelector("#dp-api-enabled")?.addEventListener("change", (e) => {
    cfg.api_server_enabled = e.target.checked;
    markDirty();
  });
  root.querySelector("#dp-api-host")?.addEventListener("input", (e) => {
    cfg.api_server_host = e.target.value.trim() || "0.0.0.0";
    markDirty();
  });
  root.querySelector("#dp-api-port")?.addEventListener("change", (e) => {
    cfg.api_server_port = parseInt(e.target.value, 10) || 5120;
    markDirty();
    renderDedicatedSubtab(root);
  });
  root.querySelector("#dp-api-key")?.addEventListener("input", (e) => {
    cfg.api_server_key = e.target.value.trim();
    markDirty();
  });
  root.querySelector("#btn-copy-curl")?.addEventListener("click", () => copyText(curlSnippet));
}
