import { apiGet, apiPost } from "../api.js";
import { icon } from "../icons.js";
import { escapeHtml, fmtCooldown, showToast } from "../utils.js";
import { loadPoolsConfig } from "./pools.js";

export async function loadSystem() {
  const container = document.getElementById("view-system");
  if (!container) return;
  try {
    const fleet = await apiGet("stats/key_fleet");
    renderSystem(container, fleet || {});
  } catch (err) {
    renderSystem(container, {});
    showToast(`加载 Key 舰队状态失败：${err.message}`, "warning");
  }
}

function renderSystem(container, fleet) {
  const nodes = fleet.nodes || [];
  container.innerHTML = `
    <section class="card">
      <div class="card-header">
        <div>
          <div class="card-title">${icon("bolt")} AI 配置助手 (Config Copilot)</div>
          <div class="card-subtitle">发送脱敏配置、可用 Provider 清单与 24h 节点体检报告给模型池，输出诊断分析与安全配置 Patch（人工确认后才生效，自动留备份）</div>
        </div>
      </div>
      <div class="card-body list-stack">
        <div class="toolbar">
          <input class="input" id="copilot-prompt" style="flex:1;" placeholder="例如：帮我分析近 24h 各节点表现，或把可用率低于 80% 的节点移到 tier2 / 调低权重" />
          <button class="btn btn-primary btn-sm" id="copilot-run">${icon("bolt", 13)} 生成分析 / 方案</button>
        </div>
        <div class="legend-row" style="gap:6px;">
          <button class="btn btn-secondary btn-xs copilot-quick" data-q="分析近 24h 各节点的可用率、延迟与熔断情况，给出优化建议">诊断 24h 节点健康</button>
          <button class="btn btn-secondary btn-xs copilot-quick" data-q="检查当前对冲延迟、超时与冷却参数是否合理，如有问题请给出调整 Patch">优化对冲与超时参数</button>
          <button class="btn btn-secondary btn-xs copilot-quick" data-q="检查是否有长期失败或熔断的节点，建议停用或降级到后备梯队">排查异常与慢节点</button>
        </div>
        <div id="copilot-result"></div>
      </div>
    </section>

    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <div class="card-title">${icon("key")} API Key 舰队健康</div>
          <span class="badge ${(fleet.quarantined_keys || 0) > 0 ? "badge-warning" : "badge-success"}">健康度 ${fleet.health_pct ?? 100}%</span>
        </div>
        <div class="card-body list-stack">
          <div class="grid-3">
            <div class="list-row"><span class="text-muted">总 Key</span><strong class="mono">${fleet.total_keys || 0}</strong></div>
            <div class="list-row"><span class="text-muted">活跃</span><strong class="mono text-success">${fleet.healthy_keys || 0}</strong></div>
            <div class="list-row"><span class="text-muted">隔离</span><strong class="mono text-danger">${fleet.quarantined_keys || 0}</strong></div>
          </div>
          ${
            nodes.length === 0
              ? `<div class="empty-state" style="padding:16px;">暂无已加载的多 Key 节点信息</div>`
              : nodes
                  .map(
                    (n) => `
                <div class="group-block" style="padding:10px 12px;">
                  <div class="toolbar" style="margin-bottom:6px;">
                    <span class="mono" style="font-size:12.5px;font-weight:600;">${escapeHtml(n.provider_id)}</span>
                    <span class="badge ${n.quarantined_keys > 0 ? "badge-warning" : "badge-success"}">${n.healthy_keys}/${n.total_keys} 正常</span>
                  </div>
                  <div class="legend-row">
                    ${(n.keys || [])
                      .map(
                        (k) => `<span class="badge ${k.status === "QUARANTINED" ? "badge-danger" : "badge-neutral"} mono">${escapeHtml(k.key_hash)}${k.status === "QUARANTINED" ? ` (${escapeHtml(k.quarantine_reason)} ${fmtCooldown(k.cooldown_seconds)})` : ""}</span>`
                      )
                      .join("")}
                  </div>
                </div>
              `
                  )
                  .join("")
          }
        </div>
      </div>

      <div class="card">
        <div class="card-header"><div class="card-title">${icon("settings")} 配置快照与数据维护</div></div>
        <div class="card-body list-stack">
          <div class="list-row">
            <div>
              <strong>导出配置快照</strong>
              <div class="field-hint">下载当前模型池完整 JSON 配置备份</div>
            </div>
            <button class="btn btn-secondary btn-sm" id="sys-export">${icon("download", 13)} 导出 JSON</button>
          </div>
          <div class="list-row">
            <div>
              <strong>导入配置快照</strong>
              <div class="field-hint">从 JSON 文件恢复模型池成员与策略</div>
            </div>
            <label class="btn btn-secondary btn-sm" style="cursor:pointer;">
              ${icon("upload", 13)} 导入 JSON
              <input type="file" id="sys-import-file" accept=".json,application/json" style="display:none;" />
            </label>
          </div>
          <div class="list-row">
            <div>
              <strong>重置全部熔断与历史指标</strong>
              <div class="field-hint">解除所有节点的冷却/深度休眠，并可选清空历史记录</div>
            </div>
            <div class="toolbar-group">
              <button class="btn btn-warning-soft btn-sm" id="sys-reset-cb">仅重置熔断</button>
              <button class="btn btn-danger-soft btn-sm" id="sys-clear-metrics">熔断+清日志</button>
            </div>
          </div>
          <div class="list-row">
            <div>
              <strong>清空成员 / 恢复默认配置</strong>
              <div class="field-hint">高危操作，执行前请先导出备份</div>
            </div>
            <div class="toolbar-group">
              <button class="btn btn-danger-soft btn-sm" id="sys-clear-members">清空成员</button>
              <button class="btn btn-danger-soft btn-sm" id="sys-reset-all">恢复默认</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  let pendingPatch = null;
  const runCopilot = async () => {
    const promptInput = container.querySelector("#copilot-prompt");
    const outBox = container.querySelector("#copilot-result");
    const runBtn = container.querySelector("#copilot-run");
    const instruction = (promptInput?.value || "").trim();
    if (!instruction) {
      showToast("请输入配置需求或诊断问题", "warning");
      return;
    }
    runBtn.disabled = true;
    outBox.innerHTML = `<div class="empty-state" style="padding:18px;">AI 配置助手正在分析脱敏配置与 24h 节点体检数据...</div>`;
    try {
      const res = await apiPost("copilot/assist", { instruction });
      pendingPatch = res.has_changes ? res.patch : null;
      const usedTag = res.provider_used ? `<span class="badge badge-neutral mono">${escapeHtml(res.provider_used)}</span>` : "";
      outBox.innerHTML = `
        <div class="list-stack">
          <div class="list-row" style="flex-direction:column;align-items:flex-start;gap:6px;border-left:3px solid var(--brand);">
            <div class="toolbar" style="width:100%;">
              <strong>AI 诊断分析</strong>
              ${usedTag}
            </div>
            <div style="white-space:pre-wrap;font-size:13px;color:var(--text-secondary);line-height:1.6;">${escapeHtml(res.analysis || "无返回分析")}</div>
          </div>
          ${
            pendingPatch
              ? `
              <div class="field">
                <div class="field-label">
                  <span>建议的配置变更预览（${escapeHtml(res.summary || "JSON Patch")}）</span>
                  <button class="btn btn-primary btn-xs" id="copilot-apply">${icon("check", 12)} 确认应用并自动备份</button>
                </div>
                <div class="code-block">${escapeHtml(JSON.stringify(pendingPatch, null, 2))}</div>
              </div>
              `
              : `<div class="field-hint">本次为只读诊断，未生成配置修改。</div>`
          }
        </div>
      `;
      outBox.querySelector("#copilot-apply")?.addEventListener("click", async () => {
        if (!pendingPatch || !confirm("确认应用此 AI 生成的配置变更？（将自动保存备份快照）")) return;
        try {
          const applied = await apiPost("copilot/apply", { patch: pendingPatch });
          showToast(`已应用变更（备份：${applied.backup_file || "已保存"}）`, "success");
          pendingPatch = null;
          await loadPoolsConfig();
        } catch (err) {
          showToast(`应用失败：${err.message}`, "error");
        }
      });
    } catch (err) {
      outBox.innerHTML = `<div class="list-row text-danger">调用失败：${escapeHtml(err.message)}</div>`;
    } finally {
      runBtn.disabled = false;
    }
  };

  container.querySelector("#copilot-run")?.addEventListener("click", runCopilot);
  container.querySelector("#copilot-prompt")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") runCopilot();
  });
  container.querySelectorAll(".copilot-quick").forEach((btn) => {
    btn.addEventListener("click", () => {
      const promptInput = container.querySelector("#copilot-prompt");
      if (promptInput) promptInput.value = btn.dataset.q || "";
      runCopilot();
    });
  });

  container.querySelector("#sys-export")?.addEventListener("click", async () => {
    try {
      const data = await apiGet("config/export");
      const blob = new Blob([typeof data === "string" ? data : JSON.stringify(data, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "llm_pool_config.json";
      a.click();
      URL.revokeObjectURL(a.href);
      showToast("配置已导出", "success");
    } catch (err) {
      showToast(`导出失败：${err.message}`, "error");
    }
  });

  container.querySelector("#sys-import-file")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!confirm("确认使用导入的 JSON 覆盖当前模型池配置？")) return;
      await apiPost("config/import_json", parsed);
      showToast("配置导入成功", "success");
      await loadPoolsConfig();
    } catch (err) {
      showToast(`导入失败：${err.message}`, "error");
    } finally {
      e.target.value = "";
    }
  });

  container.querySelector("#sys-reset-cb")?.addEventListener("click", async () => {
    await apiPost("circuit/reset", { clear_history: false });
    showToast("已重置所有节点熔断状态", "success");
    await loadSystem();
  });

  container.querySelector("#sys-clear-metrics")?.addEventListener("click", async () => {
    if (!confirm("确认重置全部熔断并清空历史监控指标？")) return;
    const res = await apiPost("circuit/reset", { clear_history: true });
    showToast(`已重置并清理 ${res.deleted_records || 0} 条历史记录`, "success");
    await loadSystem();
  });

  container.querySelector("#sys-clear-members")?.addEventListener("click", async () => {
    if (!confirm("确认清空全部模型池成员？")) return;
    await apiPost("config/clear_members", {});
    showToast("已清空全部成员", "success");
    await loadPoolsConfig();
  });

  container.querySelector("#sys-reset-all")?.addEventListener("click", async () => {
    if (!confirm("确认将全部插件配置恢复为出厂默认值？")) return;
    await apiPost("config/reset_all", {});
    showToast("已恢复默认配置", "success");
    await loadPoolsConfig();
  });
}
