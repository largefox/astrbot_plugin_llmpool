# Changelog

## 1.0.8

- **核心调度与容错算法全面升级（6 项优化）**：
  - **时间衰减 EWMA 与空闲探索奖励**：延迟与 TTFT 统计引入衰减机制（10m 宽限 / 15m 半衰期），提升流式 TTFT 权重，并为长期空闲的健康节点提供适度探索奖励，避免「一次慢就永久冷落」；
  - **Half-Open 单飞探活与 429 指数退避**：冷却到期后仅放行单个探测请求验证恢复，防止恢复瞬间惊群打垮节点；429 限流支持 `Retry-After` 解析与 ±15% 抖动指数退避；
  - **动态流式首字对冲（Dynamic Stream TTFT Hedging）**：在 `text_chat_stream()` 中补齐流式首字竞速对冲，并支持按分组历史首字延迟中位数动态计算对冲阈值；
  - **毒丸请求与内容安全护栏**：精准识别 400 上下文超限（`max_prompt_tokens`）与 422 内容安全拒答，归类为 `BAD_REQUEST` 而不误杀节点熔断器；
  - **上下文长度感知路由**：支持按成员 `max_context_tokens` 与请求估算 token 自动过滤超限节点；
  - **硬并发上限与 60s 滑动窗口 RPM 压力溢出**：支持 `enable_hard_concurrency_cap` 硬并发保护与全满时的优雅回退。
- **并发安全、错误分类与 SQLite 性能加固**：
  - 修复流式/非流式并发请求共享实例超时属性竞态，以及空 `TimeoutError` 报错文案与 HTTP 状态码子串误匹配；
  - SQLite 启用 `WAL` + `NORMAL` + `busy_timeout=5000`，移除只读查询锁并将周热力图聚合下推至 SQL；Windows 熔断快照写入增加 `PermissionError` 重试与启动残留 `.tmp` 清理。
- **全新模块化管理控制台（`pages/pool_manager`）**：
  - 重构拆分旧版单文件前端为 14 个零构建 ESM/CSS 模块，修复 AstrBot 沙盒 iframe 下 `localStorage` 异常、拓扑卡片筛选与活跃组切换、智能诊断建议渲染；
  - **新增 AI 配置助手（Config Copilot）**：在「系统维护」顶部提供脱敏配置 + 24h 节点体检诊断、安全白名单 JSON Patch 预览与自动备份应用。

## 1.0.6

- **修复 AstrBot 4.30 下「模型池尚未被选为对话模型」误报与调用统计缺失**：
  - AstrBot 4.30 将根配置项 `agent_runner` 迁移为 `agent`（`agent.runtime` +
    `agent.config.model`）。原实现只读取旧键 `agent_runner`，导致配置完全正确时
    管理面板仍报「⚠️ 模型池（llm-pool）尚未被选为对话模型或回退对话模型」。
    现在 `lifecycle.detect_pool_selection` 同时兼容新旧两种布局，并额外参考
    运行时 `ProviderManager` 的实际选中状态；
  - 同时扫描全部配置档案（`astrbot_config_mgr.confs`），不再只看默认配置，
    修复「按会话/群绑定配置文件」时检测结果错误的问题。
- **修复虚拟入口未声明 `modalities` 导致请求被 AstrBot 绕过**：
  - AstrBot 4.30 通过 `provider.provider_config["modalities"]` 决定两件事：
    `select_image_provider` 会在主模型不支持图片时把请求切换给「支持图片的回退
    模型」，而 `_func_tool_for_provider` 会在非空 `modalities` 缺少 `tool_use`
    时直接清空工具集。插件此前未声明该字段（读作「不支持」），于是带图片的消息
    会静默绕过模型池、工具调用也会被丢弃；
  - 新增 `constants.POOL_MODALITIES = ["text", "image", "audio", "tool_use"]`，
    主池与所有专用节点池的规范配置都会写入该字段，使 AstrBot 认为入口模型
    支持全部模态（真正的按需筛选仍由插件内部完成）。
- `sync_pool_runtime` 现在会在 `modalities` 与规范配置不一致时重新加载 Provider，
  使长期运行的进程无需重启即可生效。
- 修复 `tests/test_import_contract.py` 未复制 `dsml_parser.py` 导致 `try/except
  ImportError` 回退到绝对导入、进而产生重复 `runtime` 模块（`bind_runtime` 失效）
  的测试缺陷。

## 1.0.5

- **修复加权故障转移下标访问报错 (`TypeError: 'PoolMember' object is not subscriptable`)**：
  - 修复 `text_chat` 开启加权故障转移 (`enable_weighted_failover`) 并在节点重试时，错误地对 `PoolMember` 对象进行二次下标取值导致抛错的问题；
  - `PoolMember` 数据类补充 `__getitem__` 与 `.get()` 方法，提供字典与序列式下标访问兼容性，增强鲁棒性。

## 1.0.4

- **新增深度休眠 (Deep Sleep) 可配置开关**：
  - 支持在插件配置及可视化管理面板中自主开启/关闭深度休眠功能；
  - 开启后（默认），遇到 502/彻底阵亡或上游欠费时将深度休眠至次日凌晨整点自动解冻复活；
  - 关闭后，仅按常规熔断冷却时长（`cooldown_seconds`）封禁，到期自动进入半开状态尝试复活探活，避免节点长时间处于不可用状态。
- **完整支持外部程序工具调用 (Tool / Function Calling)**：
  - 新增 `OpenAIToolSetAdapter` 适配器，将客户端请求的 `tools` 与 `functions` 规范映射为 AstrBot `ToolSet` 协议，解决 AstrBot 内部因 `tools is None` 忽略上游模型返回工具调用的问题；
  - 完整保留 `messages` 历史上下文中 `assistant` 的 `tool_calls` 与 `tool` 角色的 `tool_call_id`，修复多轮工具调用时上游报错 400 Bad Request 的问题；
  - 规范响应格式：当模型决定调用工具时，正确返回标准的 `tool_calls` 结构并设置 `finish_reason: "tool_calls"`（同时兼容非流式与流式 SSE 分块）；
  - 实时抓包模块同步支持工具调用捕获与函数参数高亮展示。
- 新增**实时内容抓包 (Prompt Inspector)**：支持在可视化页面中查看每一次提交给 LLM 的完整 System Prompt、多轮上下文、当前提示词、多模态附件及 LLM 完整返回内容。
- 新增对外 OpenAI 兼容 HTTP 服务（默认端口 5120），支持将模型池路由与高可用梯队暴露给外部程序（NextChat/Cursor/Open WebUI 等）使用，支持流式 SSE、非流式与 Bearer 密钥认证
- 优化 Provider 发现与导入：支持从 AstrBot 静态配置中自动识别可用对话模型，自动过滤非聊天类型（TTS/STT/Embeddings 等）
- 增强前端模型池配置管理：支持手动输入自定义 Provider ID，已配置成员始终在下拉列表中保留
- 修复专用节点池模板字段丢失问题（保存时补全 `__template_key: "pool"`）
- 优化配置卡片展开与表格展示样式，提升大屏幕及嵌套排版体验
- 更新 metadata 描述与版本号

## 1.0.2

- 修复 `providers.py` logger 导入：`from astrbot` → `from astrbot.api`
