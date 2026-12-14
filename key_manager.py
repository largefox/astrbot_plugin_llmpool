"""Key-level management, rotation, and bad-key quarantine for Providers."""

from __future__ import annotations

import asyncio
import hashlib
import re
import time
from typing import Any

try:
    from .circuit_breaker import ErrorCategory, classify_error, extract_http_status_code
except ImportError:
    from circuit_breaker import ErrorCategory, classify_error, extract_http_status_code

_RE_AUTH_CODE = re.compile(r"(?<!\d)(?:401|403)(?!\d)")


def hash_key(key: str) -> str:
    """Return a short prefix/hash safe for logging and tracking."""
    if not key:
        return "empty"
    h = hashlib.sha256(key.encode("utf-8")).hexdigest()[:8]
    prefix = key[:6] if len(key) >= 6 else key
    return f"{prefix}..{h}"


def is_auth_error(exc: Exception | str) -> bool:
    """Check if exception represents an invalid/expired key (401/403/invalid api key)."""
    if classify_error(exc) == ErrorCategory.UPSTREAM_DEAD:
        return False
    status_code = extract_http_status_code(exc)
    if status_code in (401, 403):
        return True
    msg = str(exc).lower()
    if _RE_AUTH_CODE.search(msg) is not None:
        return True
    return any(
        k in msg
        for k in (
            "unauthorized",
            "invalid_api_key",
            "invalid api key",
            "authentication",
            "incorrect api key",
            "api_key_invalid",
            "forbidden",
            "permission denied",
        )
    )


def is_rate_limit_error(exc: Exception | str) -> bool:
    """Check if exception represents a 429/rate limit failure."""
    return classify_error(exc) == ErrorCategory.RATE_LIMIT


def is_quota_error(exc: Exception | str) -> bool:
    """Check if exception represents an insufficient quota / balance exhausted failure."""
    return classify_error(exc) == ErrorCategory.INSUFFICIENT_QUOTA


class KeyManager:
    """Manages active keys, fair rotation, and bad-key quarantine per Provider."""

    def __init__(
        self,
        quarantine_duration: float = 3600.0,
        ratelimit_cooldown: float = 90.0,
    ) -> None:
        self.quarantine_duration = quarantine_duration
        self.ratelimit_cooldown = ratelimit_cooldown
        self._provider_cursors: dict[str, int] = {}
        # provider_id -> {key: quarantine_until_monotonic}
        self._quarantined_keys: dict[str, dict[str, float]] = {}
        # provider_id -> {key: quarantine_reason}
        self._quarantine_reasons: dict[str, dict[str, str]] = {}
        self._lock = asyncio.Lock()

    def get_valid_keys(self, provider_id: str, all_keys: list[str]) -> list[str]:
        """Return non-quarantined keys for a provider."""
        if not all_keys:
            return [""]
        now = time.monotonic()
        quarantined = self._quarantined_keys.get(provider_id, {})
        valid = [k for k in all_keys if quarantined.get(k, 0.0) <= now]
        if valid:
            return valid
        # If all keys are quarantined, pick the one expiring earliest as canary/trial
        return [min(all_keys, key=lambda k: quarantined.get(k, 0.0))]

    def get_ordered_valid_keys(self, provider_id: str, all_keys: list[str]) -> list[str]:
        """Return non-quarantined keys rotated by cursor for fair round-robin distribution."""
        clean_keys = [str(k).strip() for k in all_keys if str(k).strip()]
        if not clean_keys:
            return [""]
        valid_keys = self.get_valid_keys(provider_id, clean_keys)
        if not valid_keys:
            return [""]
        cursor = self._provider_cursors.get(provider_id, 0)
        self._provider_cursors[provider_id] = (cursor + 1) % len(valid_keys)
        idx = cursor % len(valid_keys)
        return valid_keys[idx:] + valid_keys[:idx]

    async def pick_next_key(self, provider_id: str, all_keys: list[str]) -> str:
        """Round-robin pick a valid key for the provider."""
        clean_keys = [str(k).strip() for k in all_keys if str(k).strip()]
        if not clean_keys:
            return ""

        async with self._lock:
            ordered = self.get_ordered_valid_keys(provider_id, clean_keys)
            return ordered[0] if ordered else ""

    def get_quarantine_reason(self, provider_id: str, key: str) -> str:
        """Return quarantine reason for key if currently quarantined, else empty string."""
        now = time.monotonic()
        quarantined = self._quarantined_keys.get(provider_id, {})
        if quarantined.get(key, 0.0) > now:
            return self._quarantine_reasons.get(provider_id, {}).get(key, "QUARANTINED")
        return ""

    async def mark_key_failure(
        self,
        provider_id: str,
        key: str,
        exc: Exception | str,
        duration: float | None = None,
    ) -> bool:
        """Quarantine a key if it suffered an auth, rate-limit, or quota failure. Returns True if quarantined."""
        if not key:
            return False

        reason: str | None = None
        cooldown: float = 0.0

        if is_auth_error(exc):
            reason = "AUTH_ERROR"
            cooldown = duration if duration is not None else self.quarantine_duration
        else:
            cat = classify_error(exc)
            if cat == ErrorCategory.RATE_LIMIT:
                reason = "RATE_LIMIT"
                cooldown = duration if duration is not None else self.ratelimit_cooldown
            elif cat == ErrorCategory.INSUFFICIENT_QUOTA:
                reason = "INSUFFICIENT_QUOTA"
                cooldown = duration if duration is not None else self.quarantine_duration

        if reason is not None:
            now = time.monotonic()
            async with self._lock:
                if provider_id not in self._quarantined_keys:
                    self._quarantined_keys[provider_id] = {}
                if provider_id not in self._quarantine_reasons:
                    self._quarantine_reasons[provider_id] = {}
                self._quarantined_keys[provider_id][key] = now + cooldown
                self._quarantine_reasons[provider_id][key] = reason
            return True
        return False

    async def mark_key_success(self, provider_id: str, key: str) -> None:
        """Clear quarantine on success."""
        if not key:
            return
        async with self._lock:
            if provider_id in self._quarantined_keys and key in self._quarantined_keys[provider_id]:
                del self._quarantined_keys[provider_id][key]
            if provider_id in self._quarantine_reasons and key in self._quarantine_reasons[provider_id]:
                del self._quarantine_reasons[provider_id][key]

    async def reset(self, provider_id: str | None = None) -> None:
        """Reset quarantine states for a specific provider or all providers."""
        async with self._lock:
            if provider_id is not None:
                self._quarantined_keys.pop(provider_id, None)
                self._quarantine_reasons.pop(provider_id, None)
                self._provider_cursors.pop(provider_id, None)
            else:
                self._quarantined_keys.clear()
                self._quarantine_reasons.clear()
                self._provider_cursors.clear()

    async def get_key_status(self, provider_id: str, all_keys: list[str]) -> list[dict[str, Any]]:
        now = time.monotonic()
        async with self._lock:
            quarantined = self._quarantined_keys.get(provider_id, {})
            reasons = self._quarantine_reasons.get(provider_id, {})
            results = []
            for k in all_keys:
                clean_k = str(k).strip()
                if not clean_k:
                    continue
                q_until = quarantined.get(clean_k, 0.0)
                remaining = max(0.0, q_until - now)
                reason = reasons.get(clean_k, "") if remaining > 0 else ""
                results.append(
                    {
                        "key_hash": hash_key(clean_k),
                        "status": "QUARANTINED" if remaining > 0 else "HEALTHY",
                        "quarantine_reason": reason,
                        "cooldown_seconds": round(remaining, 1),
                        "quarantine_remaining_seconds": round(remaining, 1),
                    }
                )
            return results

    async def get_fleet_summary(self, provider_keys_map: dict[str, list[str]]) -> dict[str, Any]:
        """Aggregate health and quarantine status across all API keys in the fleet."""
        now = time.monotonic()
        total_keys = 0
        healthy_keys = 0
        quarantined_keys = 0
        node_details = []

        async with self._lock:
            for pid, keys in provider_keys_map.items():
                clean_keys = [str(k).strip() for k in keys if str(k).strip()]
                if not clean_keys:
                    continue
                q_map = self._quarantined_keys.get(pid, {})
                r_map = self._quarantine_reasons.get(pid, {})
                node_q = 0
                node_h = 0
                key_items = []
                for k in clean_keys:
                    total_keys += 1
                    rem = max(0.0, q_map.get(k, 0.0) - now)
                    reason = r_map.get(k, "") if rem > 0 else ""
                    if rem > 0:
                        quarantined_keys += 1
                        node_q += 1
                        key_items.append({
                            "key_hash": hash_key(k),
                            "status": "QUARANTINED",
                            "quarantine_reason": reason,
                            "cooldown_seconds": round(rem, 1),
                            "quarantine_remaining_seconds": round(rem, 1),
                        })
                    else:
                        healthy_keys += 1
                        node_h += 1
                        key_items.append({
                            "key_hash": hash_key(k),
                            "status": "HEALTHY",
                            "quarantine_reason": "",
                            "cooldown_seconds": 0.0,
                            "quarantine_remaining_seconds": 0.0,
                        })

                node_details.append({
                    "provider_id": pid,
                    "total_keys": len(clean_keys),
                    "healthy_keys": node_h,
                    "quarantined_keys": node_q,
                    "keys": key_items,
                })

        return {
            "total_keys": total_keys,
            "healthy_keys": healthy_keys,
            "quarantined_keys": quarantined_keys,
            "health_pct": round(healthy_keys / total_keys * 100.0, 1) if total_keys > 0 else 100.0,
            "nodes": node_details,
        }
