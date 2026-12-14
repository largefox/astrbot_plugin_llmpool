"""AI Config Copilot for AstrBot LLM Pool plugin: redacted diagnostics and safe JSON patch generation."""

from __future__ import annotations

import copy
import json
import re
from typing import Any

_SENSITIVE_KEYS = frozenset({
    "api_key",
    "api_keys",
    "api_server_key",
    "key",
    "sync_token",
    "admin_key",
    "authorization",
    "token",
    "secret",
    "password",
})

_ALLOWED_PATCH_KEYS = frozenset({
    "members",
    "strategy",
    "failover",
    "max_attempts",
    "cooldown_seconds",
    "stream_timeout",
    "chunk_stall_timeout",
    "request_timeout_seconds",
    "global_timeout_seconds",
    "suppress_error_raise",
    "enable_congestion_promotion",
    "congestion_latency_threshold",
    "enable_hedging",
    "hedging_delay_seconds",
    "enable_dynamic_hedging",
    "enable_hard_concurrency_cap",
    "retry_after_seconds",
    "enable_weighted_failover",
    "enable_deep_sleep",
    "daily_reset_hour",
    "ratelimit_cooldown_seconds",
    "model_request_interval_seconds",
    "ratelimit_allowed_fails",
    "timeout_allowed_fails",
    "badrequest_allowed_fails",
    "aggressive_allowed_fails",
    "fallbacks",
    "model_group_alias",
    "verbose_logging",
    "dedicated_pools",
})


def redact_config_for_llm(obj: Any) -> Any:
    """Recursively mask all credentials before sending config context to any LLM."""
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            key_lower = str(k).lower()
            if key_lower in _SENSITIVE_KEYS or key_lower.endswith("_key") or key_lower.endswith("_secret"):
                if isinstance(v, list):
                    out[k] = ["***REDACTED***"] * len(v)
                else:
                    out[k] = "***REDACTED***" if v else ""
            else:
                out[k] = redact_config_for_llm(v)
        return out
    if isinstance(obj, list):
        return [redact_config_for_llm(x) for x in obj]
    return obj


def sanitize_copilot_patch(raw_patch: Any) -> dict[str, Any]:
    """Strip any disallowed or credential-bearing keys from an LLM-proposed config patch."""
    if not isinstance(raw_patch, dict):
        return {}
    clean: dict[str, Any] = {}
    for k, v in raw_patch.items():
        if k in _ALLOWED_PATCH_KEYS:
            clean[k] = copy.deepcopy(v)
    return clean


def extract_json_object(text: str) -> dict[str, Any]:
    """Extract a JSON object from raw LLM output (handling optional markdown code fences)."""
    raw = str(text or "").strip()
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw, re.DOTALL | re.IGNORECASE)
    if fence:
        raw = fence.group(1)
    else:
        start = raw.find("{")
        end = raw.rfind("}")
        if start != -1 and end > start:
            raw = raw[start : end + 1]
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("Copilot response is not a JSON object")
    return parsed


def build_node_health_summary(
    node_stats: list[dict[str, Any]] | None,
    circuit_status: dict[str, dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    """Combine 24h node stats and real-time circuit breaker status into a compact scorecard."""
    cb_map = circuit_status if isinstance(circuit_status, dict) else {}
    seen: set[str] = set()
    rows: list[dict[str, Any]] = []

    for item in node_stats or []:
        if not isinstance(item, dict):
            continue
        pid = str(item.get("provider_id") or "").strip()
        if not pid:
            continue
        seen.add(pid)
        total = int(item.get("total_requests") or 0)
        succ = int(item.get("success_count") or 0)
        fail = int(item.get("failure_count") or max(0, total - succ))
        sr = round((succ / total) * 100.0, 2) if total > 0 else 100.0
        avg_lat = round(float(item.get("avg_latency") or 0.0), 2)
        avg_ttft = round(float(item.get("avg_ttft") or 0.0), 2)
        cb = cb_map.get(pid) or {}
        state = str(cb.get("state") or "CLOSED")
        cooldown = round(float(cb.get("cooldown_remaining") or 0.0), 1)
        rows.append({
            "provider_id": pid,
            "total_requests_24h": total,
            "success_count_24h": succ,
            "failure_count_24h": fail,
            "success_rate_pct": sr,
            "avg_latency_s": avg_lat,
            "avg_ttft_s": avg_ttft,
            "circuit_state": state,
            "cooldown_remaining_s": cooldown,
        })

    for pid, cb in cb_map.items():
        if pid in seen or not isinstance(cb, dict):
            continue
        rows.append({
            "provider_id": pid,
            "total_requests_24h": 0,
            "success_count_24h": 0,
            "failure_count_24h": 0,
            "success_rate_pct": 100.0,
            "avg_latency_s": 0.0,
            "avg_ttft_s": 0.0,
            "circuit_state": str(cb.get("state") or "CLOSED"),
            "cooldown_remaining_s": round(float(cb.get("cooldown_remaining") or 0.0), 1),
        })

    rows.sort(key=lambda r: (-int(r["total_requests_24h"]), r["provider_id"]))
    return rows


def build_copilot_prompts(
    *,
    instruction: str,
    redacted_config: dict[str, Any],
    node_analysis: list[dict[str, Any]],
    available_providers: list[dict[str, Any]] | None = None,
) -> tuple[str, str]:
    """Build (system_prompt, user_prompt) for AstrBot LLM Pool Config Copilot."""
    system_prompt = (
        "You are AstrBot LLM Pool Config Copilot. Analyze the current plugin pool configuration, "
        "24h node health scorecard, and available AstrBot providers, then answer the user's request.\n"
        "Respond ONLY with a valid JSON object matching this exact schema:\n"
        "{\n"
        '  "analysis": "concise Chinese diagnosis/explanation",\n'
        '  "summary": "short 1-line Chinese summary of proposed config changes (or empty string if read-only)",\n'
        '  "patch": { /* optional partial top-level plugin config keys to update; omit or {} if no changes needed */ }\n'
        "}\n"
        "Rules:\n"
        "1. NEVER modify api_server_key, api_server_host, api_server_port, api_server_enabled, or any credentials.\n"
        "2. Only include keys inside 'patch' that actually need changing (e.g., members, fallbacks, model_group_alias, dedicated_pools, hedging_delay_seconds, ratelimit_cooldown_seconds, cooldown_seconds, max_attempts, enable_hedging, enable_dynamic_hedging, enable_hard_concurrency_cap).\n"
        "3. When modifying 'members', preserve ALL existing member entries and their fields (including __template_key='provider') and only change/add/disable the targeted items.\n"
        "4. When modifying 'fallbacks', use list of {__template_key: 'fallback_rule', source_group, target_group}. When modifying 'dedicated_pools', preserve existing pools and __template_key='pool'."
    )
    user_payload: dict[str, Any] = {
        "user_instruction": instruction,
        "current_config_redacted": redacted_config,
        "node_health_scorecard_24h": node_analysis,
    }
    if available_providers is not None:
        user_payload["available_astrbot_providers"] = available_providers
    return system_prompt, json.dumps(user_payload, ensure_ascii=False, indent=2)
