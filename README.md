# LLM 模型池 (`astrbot_plugin_llmpool`)

![Version](https://img.shields.io/badge/version-1.0.8-6366f1?style=flat-square)
![AstrBot](https://img.shields.io/badge/AstrBot-%3E%3D4.26.0-10b981?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

> **把大模型当牛马管！让你的模型背上 KPI：能者上、庸者下，慢的优化、崩的开除！**  
> 多梯队竞争、动态流式首字对冲、智能熔断探活、AI 配置助手与全新 KPI 可视化看板，让你的 Bot 用上最稳、最卷的模型梯队。

---

## 核心亮点

| 功能点 | 介绍 |
|---|---|
| 🏢 **末位淘汰与单飞探活** | 慢节点、报错节点自动熔断停职；冷却到期后**单飞探测**验伤复职，杜绝惊群二次击垮 |
| 🏇 **多梯队组间竞争** | `tier1` 主力 → `tier2` 缓冲 → `tier3` 保底自动故障转移，支持组内加权重试与拥堵提权 |
| ⚡ **动态流式首字对冲** | 流式与非流式均支持 TTFT 竞速对冲；按分组历史首字延迟自动计算阈值，谁先吐字算谁的 |
| 🧠 **时间衰减 EWMA & 探索** | 延迟/TTFT 统计随时间自然衰减，配合空闲探索奖励，避免「偶发卡顿就永久打入冷宫」 |
| 🛡️ **精准报错与上下文护栏** | 精准识别 400 超长上下文与 422 内容安全拒答（不误杀节点），并按上下文容量自动筛除超限节点 |
| 🤖 **AI 配置助手 (Copilot)** | 控制台内置 AI 诊断助手：自动脱敏密钥 + 24h 节点体检，输出安全 JSON Patch，确认后自动备份生效 |
| 🏕️ **专用隔离节点池** | 轻量判定、摘要、识图等可独立开小灶（如 `light_llm_pool`），严格组隔离，绝不挤占主力配额 |
| 🌐 **对外 OpenAI 兼容服务** | 内置标准 OpenAI 兼容 HTTP API（默认 `:5120`），一键把模型池红利共享给外部工具与脚本 |
| 📊 **全新模块化 KPI 看板** | 5 大工作台视图：拓扑链路、效能漏斗、7×24 热力图、实时抓包、Key 舰队健康一目了然 |

---

## 工作原理

插件不修改 AstrBot 内核，只注册并维护一个稳定的虚拟「路由总监」Provider（默认 `llm-pool`，自动声明完整 `text / image / audio / tool_use` 模态以适配 AstrBot 4.30+）：

```mermaid
flowchart LR
    A[业务请求 / AstrBot / 外部 OpenAI 客户端] --> B["llm-pool (虚拟路由总监)"]
    B --> C["第一梯队 tier1<br/>高性价比主力 · 并发/EWMA 调度"]
    C -- "慢节点卡顿" --> C2["同组动态 TTFT 对冲竞速"]
    C -- "全员熔断 / 拥堵提权" --> D["第二梯队 tier2<br/>中流砥柱缓冲"]
    D -- "故障转移" --> E["第三梯队 tier3<br/>末级兜底扛雷"]
    B -. "专用虚拟模型名" .-> F["专用节点池<br/>如 light_llm_pool (严格隔离)"]
```

- 池成员必须是 AstrBot 中已配置好的真实模型提供商；**插件自身不持有任何上游 API Key**。
- 含图片请求会自动筛选 `supports_vision: true` 的节点；长上下文请求会自动过滤超出 `max_context_tokens` 的节点。
- 多 Key 节点内置独立 **API Key 舰队隔离**：单 Key 限流或失效时自动切 Key，无需直接熔断整个节点。

---

## 核心调度与容错机制

### 1. 派活策略（路由算法）

| 策略 | 说明 |
|---|---|
| `usage-based-routing-v2` | **默认推荐**：综合时间衰减 EWMA 延迟、流式 TTFT、并发负载、60s 滑动窗口 RPM 压力与空闲探索奖励动态打分 |
| `least_busy` | 最闲优先（最低当前并发优先） |
| `latency_based` | 最快优先（最低历史延迟优先） |
| `weighted_random` | 按节点权重随机派单 |
| `round_robin` | 顺次轮询接单 |
| `ordered_failover` | 严格按列表顺序依次故障转移 |

### 2. 智能绩效考核（熔断器）

- **429 限流**：解析上游 `Retry-After` 头并配合 ±15% 抖动指数退避，按限流冷却时长精准避让。
- **401 / 402 欠费或 410 废弃 / 502 彻底失效**：判定严重故障；开启**深度休眠**（默认开启）后将休眠至次日凌晨 `02:00` 自动解冻复查。
- **400 超长上下文 / 422 内容安全拒答**：归类为客户端/内容安全错误（`BAD_REQUEST`），**不惩罚节点健康分、不误触熔断**。
- **Half-Open 单飞探活**：冷却结束后只放行 1 个探测请求验伤，成功则恢复接单，失败则继续冷却。
- **全员阵亡抢救**：当所有候选节点均处于冷却时，触发兜底放行避免请求彻底卡死。

### 3. 高阶调优特性

- **动态流式首字对冲 (Dynamic Stream TTFT Hedging)**：自动根据分组历史首字延迟中位数计算对冲触发线（`clamp(1.8 × median, 3s, 上限)`），主节点卡顿即拉起同组备选并发赛马，先出首字者胜出并立即取消慢分支。
- **硬并发上限与溢出 (`enable_hard_concurrency_cap`)**：当主力梯队所有节点达到并发/RPM 上限时自动溢出至下一梯队；全梯队均满载时优雅回退避免直接拒单。
- **组内加权重试 (`enable_weighted_failover`)** 与 **拥堵提权 (`enable_congestion_promotion`)**：同组失败按权重重选，高峰期主力组持续拥堵或大面积熔断时自动提拔后备梯队。
- **激进抢跑模式 (`aggressive_mode`)**：专为免费 / Flash 节点打造，更高容错额度与更短冷却，充分榨干免费额度。

---

## 全新可视化控制台（5 大视图）

在 AstrBot 侧边栏打开 `pool_manager` 即可进入全新模块化管理控制台（支持亮/暗主题切换）：

| 视图 | 核心内容 |
|---|---|
| 🗺️ **总览与拓扑** | 24h 请求总量、可用率、均耗 / TTFT、对冲收益 KPI；可点击筛选的梯队拓扑链路与一键「设为活跃」；实时节点健康矩阵与单节点熔断重置 |
| 📊 **效能与分析** | 主链梯队吸收漏斗、专用池吞吐分布、24h 时段画像、7×24 周拥堵热力图、故障根因归因、对冲赛马统计与智能诊断建议 |
| 🎛️ **模型池编排** | **成员与梯队**（一键导入 AstrBot Provider、拖拽/分组、权重/并发/RPM/上下文上限）、**调度与容错策略**、**专用池与外部 API** |
| 📜 **日志与抓包** | 按节点/状态/关键词检索实时调用流水；**按需实时抓包**查看完整 Prompt / System Prompt / 上下文与回复（关闭页面即 0 额外开销） |
| 🛠️ **系统维护** | **AI 配置助手 (Config Copilot)**（置顶，支持快捷诊断、安全 Patch 预览与自动备份应用）、API Key 舰队健康、配置快照导入/导出、熔断与默认重置 |

---

## 快速上手

1. 在 AstrBot 插件市场安装或克隆本仓库至 `data/plugins/astrbot_plugin_llm_pool` 并启用插件。
2. 打开侧边栏的 **`pool_manager`** 页面。
3. 进入 **「模型池编排 → 成员与梯队」**，点击 **导入 Provider** 一键导入已在 AstrBot 配置好的对话模型。
4. （可选）为成员分配梯队（如 `tier1`、`tier2`、`tier3`），并在 **跨组回退链** 中配置降级路径（`tier1 → tier2 → tier3`）。
5. 点击 **保存配置**。
6. 前往 AstrBot **提供商设置**，将默认对话模型（或回退对话模型）选为 `llm-pool` 即可生效。

> 💡 `llm-pool` 是虚拟路由入口，无需填写 API Key 或 Base URL，也不用手动拉取模型列表。

---

## 对外提供 OpenAI 兼容 API 服务

除供 AstrBot 内部使用外，插件还可开启独立的 **OpenAI 兼容 HTTP 网关**，让外部应用（NextChat、Open WebUI、Cursor、自动化脚本等）共享同一套模型池、熔断器与 KPI 看板：

1. 在控制台进入 **「模型池编排 → 专用池与外部 API」**。
2. 开启 **外部 OpenAI 兼容 HTTP 服务**，按需配置监听地址、端口（默认 `5120`）与认证密钥（留空则免密），保存后热启动。
3. 外部客户端接入参数：
   - **Base URL**：`http://<服务器IP>:5120/v1`
   - **API Key**：填写你设置的密钥
   - **Model**：`llm-pool`（主力池）或你配置的专用池虚拟模型名（如 `light-pool-router`）
4. 支持接口：
   - `POST /v1/chat/completions`（完整支持流式 SSE、非流式及 Tool Calling）
   - `GET /v1/models`
   - `GET /health`

---

## AI 配置助手 (Config Copilot)

在 **「系统维护」** 顶部卡片即可直接用自然语言诊断或调优模型池（例如：「分析近 24h 节点表现」「停用可用率低于 80% 的节点」「优化对冲延迟与冷却参数」）：

- **严格脱敏**：发送给 LLM 前自动递归屏蔽所有 `api_server_key`、`api_key`、`token`、`secret` 等敏感字段。
- **白名单校验**：后端仅允许应用安全调度字段的 JSON Patch，绝不允许修改端口、监听地址或认证密钥。
- **人工确认 + 自动备份**：生成预览后需点击「确认应用」，落盘前自动在插件数据目录保存带时间戳的 `config.backup.<ts>.json` 快照。

---

## 致谢 (Credit)

- [qunliaotuplijmoxlunhuan](https://github.com/zjj1280637679-ship-it/qunliaotuplijmoxlunhuan-) — 群聊图片转述模型循环插件
- [LiteLLM](https://github.com/BerriAI/litellm) — `usage-based-routing-v2` 调度算法设计参考

## 许可证

MIT License. See [LICENSE](LICENSE).
