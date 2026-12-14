from __future__ import annotations

from typing import Final

POOL_PROVIDER_TYPE: Final = "llm_pool"
POOL_PROVIDER_ID: Final = "llm-pool"
POOL_MODEL_NAME: Final = "llm-pool-router"
POOL_DISPLAY_NAME: Final = "LLM 智能模型池（路由入口）"

# The virtual pool Provider must declare every modality it can forward.
# AstrBot >= 4.30 resolves `modalities` for two decisions:
#   * ``capabilities.supports_modality`` gates ``select_image_provider``, which
#     swaps the chat provider for an image-capable fallback when the request
#     still carries images.  An undeclared list (``None``) reads as "no image
#     support", so image messages would silently bypass the pool.
#   * ``tool_loop_agent_runner._func_tool_for_provider`` clears the tool set
#     when a non-empty ``modalities`` list omits ``tool_use``.
# The pool forwards each request to a member that actually satisfies it, so it
# advertises the full set.
POOL_MODALITIES: Final[list[str]] = ["text", "image", "audio", "tool_use"]

POOL_DEFAULT_CONFIG: Final[dict[str, object]] = {
    "id": POOL_PROVIDER_ID,
    "provider": POOL_PROVIDER_ID,
    "type": POOL_PROVIDER_TYPE,
    "provider_type": "chat_completion",
    "enable": True,
    "model": POOL_MODEL_NAME,
    "key": [],
    "modalities": list(POOL_MODALITIES),
    "hint": "插件管理的虚拟路由入口；无需填写 API Key 或 API Base URL。",
}

# Default per-pool overrideable settings.  When a dedicated pool config does
# not specify a field, the corresponding global value is used.
DEDICATED_POOL_DEFAULTS: Final[dict[str, object]] = {
    "strategy": "",                 # empty = inherit global strategy
    "max_attempts": 0,              # 0 = inherit global max_attempts
    "request_timeout_seconds": 0,   # 0 = inherit global
    "stream_timeout": 0,            # 0 = inherit global
    "strict_group": False,
}

IMAGE_CAPTION_REFERENCE_KEYS: Final[frozenset[str]] = frozenset(
    {
        "image_caption_provider_id",
        "default_image_caption_provider_id",
    }
)
