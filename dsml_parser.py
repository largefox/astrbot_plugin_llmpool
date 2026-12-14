"""DSML (DeepSeek Markup Language) parser and fallback transpiler for Tool Calling.

Converts raw DSML tags (leaked by upstream proxies/channels that fail to decode
DeepSeek Tool Calls) into standard OpenAI tool_calls and AstrBot LLMResponse fields.
"""

from __future__ import annotations

import json
import re
import uuid
from typing import Any

# Fast check for any DSML token variant (supports fullwidth ｜ and halfwidth |)
_DSML_TOKEN_RE = re.compile(r"</?[|｜]\s*DSML\s*[|｜]", re.IGNORECASE)

# Match an invoke block:
# <｜DSML｜ invoke name="foo"> ... </｜DSML｜ invoke>
_INVOKE_BLOCK_RE = re.compile(
    r"<[|｜]\s*DSML\s*[|｜]\s*invoke"
    r"(?:"
    r'(?:\s+name\s*=\s*["\'](?P<name_attr>[^"\']+)["\'])|'
    r'(?:\s*:\s*(?P<name_colon>[^\s>]+))|'
    r'(?:\s+(?P<name_bare>[a-zA-Z0-9_\.\-]+))'
    r")?[^>]*>"
    r"(?P<body>.*?)"
    r"</[|｜]\s*DSML\s*[|｜]\s*invoke\s*>",
    re.DOTALL | re.IGNORECASE,
)

# Match a parameter block inside invoke body:
# <｜DSML｜ parameter name="bar" string="false">val</｜DSML｜ parameter>
_PARAMETER_RE = re.compile(
    r"<[|｜]\s*DSML\s*[|｜]\s*parameter"
    r'(?:\s+name\s*=\s*["\'](?P<param_name>[^"\']+)["\'])?'
    r'(?:\s+string\s*=\s*["\'](?P<is_str>[^"\']+)["\'])?[^>]*>'
    r"(?P<param_val>.*?)"
    r"</[|｜]\s*DSML\s*[|｜]\s*parameter\s*>",
    re.DOTALL | re.IGNORECASE,
)

# Fallback pattern for truncated/malformed outputs where leading <invoke> is missing
# e.g., [{"prompt": ...}]</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>
_TRUNCATED_JSON_RE = re.compile(
    r"(?P<json_data>\[.*?\]|\{.*?\})\s*"
    r"</[|｜]\s*DSML\s*[|｜]\s*parameter\s*>",
    re.DOTALL | re.IGNORECASE,
)

# Pattern to strip entire DSML calls blocks from response text
_FULL_CALLS_BLOCK_RE = re.compile(
    r"<[|｜]\s*DSML\s*[|｜]\s*calls\s*>.*?</[|｜]\s*DSML\s*[|｜]\s*calls\s*>",
    re.DOTALL | re.IGNORECASE,
)

# Pattern to strip any stray/broken DSML tags
_STRAY_TAGS_RE = re.compile(
    r"</?[|｜]\s*DSML\s*[|｜][^>]*>",
    re.IGNORECASE,
)


def has_dsml(text: str | None) -> bool:
    """Return True if the text contains any DSML markup tokens."""
    if not text or not isinstance(text, str):
        return False
    return bool(_DSML_TOKEN_RE.search(text))


def _parse_param_value(raw_val: str, is_str_flag: bool = False) -> Any:
    """Attempt to decode parameter value to native Python JSON types."""
    val = raw_val.strip()
    if not val:
        return ""
    if not is_str_flag:
        try:
            return json.loads(val)
        except Exception:
            pass
    else:
        # Even if string="true", check if it's a JSON array or object
        if (val.startswith("{") and val.endswith("}")) or (
            val.startswith("[") and val.endswith("]")
        ):
            try:
                return json.loads(val)
            except Exception:
                pass
    return val


def parse_dsml_tool_calls(
    text: str,
    default_tool_name: str | None = None,
) -> tuple[str | None, list[dict[str, Any]]]:
    """Parse DSML markup from model output and convert into OpenAI-style tool_calls.

    Returns:
        (clean_text, tool_calls)
        clean_text: Remaining response text with DSML blocks removed, or None if empty.
        tool_calls: List of dicts matching OpenAI tool_calls structure.
    """
    if not text or not isinstance(text, str) or not has_dsml(text):
        return text or None, []

    tool_calls: list[dict[str, Any]] = []

    # 1. Standard parsing: iterate over <invoke> blocks
    invoke_matches = list(_INVOKE_BLOCK_RE.finditer(text))

    for idx, inv in enumerate(invoke_matches):
        func_name = (
            inv.group("name_attr")
            or inv.group("name_colon")
            or inv.group("name_bare")
            or default_tool_name
            or "tool_call"
        ).strip()
        body = inv.group("body") or ""

        # Check for <parameter> elements
        params: dict[str, Any] = {}
        param_matches = list(_PARAMETER_RE.finditer(body))
        if param_matches:
            for p_idx, p_m in enumerate(param_matches):
                p_name = p_m.group("param_name") or f"arg_{p_idx}"
                p_raw = p_m.group("param_val") or ""
                is_str = (p_m.group("is_str") or "").lower() == "true"
                params[p_name] = _parse_param_value(p_raw, is_str_flag=is_str)
        else:
            # Maybe the body itself is a raw JSON string
            body_clean = body.strip()
            if body_clean:
                try:
                    parsed_body = json.loads(body_clean)
                    if isinstance(parsed_body, dict):
                        params = parsed_body
                    elif isinstance(parsed_body, list) and len(parsed_body) == 1 and isinstance(parsed_body[0], dict):
                        params = parsed_body[0]
                    else:
                        params = {"arguments": parsed_body}
                except Exception:
                    params = {"arguments": body_clean}

        # Handle case where a single parameter holds the entire arguments dict/list
        if len(params) == 1:
            only_val = next(iter(params.values()))
            if isinstance(only_val, dict):
                params = only_val
            elif isinstance(only_val, list) and len(only_val) == 1 and isinstance(only_val[0], dict):
                params = only_val[0]

        tool_calls.append({
            "index": idx,
            "id": f"call_{uuid.uuid4().hex[:8]}",
            "type": "function",
            "function": {
                "name": func_name,
                "arguments": json.dumps(params, ensure_ascii=False),
            },
        })

    # 2. Resilient fallback for truncated outputs missing <invoke> opening tag
    # e.g., [{"prompt": "...", "steer": false}]</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>
    if not tool_calls:
        trunc_match = _TRUNCATED_JSON_RE.search(text)
        if trunc_match:
            raw_json = trunc_match.group("json_data").strip()
            try:
                parsed_json = json.loads(raw_json)
                if isinstance(parsed_json, dict):
                    args = parsed_json
                elif isinstance(parsed_json, list) and len(parsed_json) == 1 and isinstance(parsed_json[0], dict):
                    args = parsed_json[0]
                elif isinstance(parsed_json, list):
                    args = {"data": parsed_json}
                else:
                    args = {"content": parsed_json}

                tool_calls.append({
                    "index": 0,
                    "id": f"call_{uuid.uuid4().hex[:8]}",
                    "type": "function",
                    "function": {
                        "name": default_tool_name or "tool_call",
                        "arguments": json.dumps(args, ensure_ascii=False),
                    },
                })
            except Exception:
                pass

    # 3. Strip DSML blocks and stray tags from the output text
    clean_text = _FULL_CALLS_BLOCK_RE.sub("", text)
    clean_text = _INVOKE_BLOCK_RE.sub("", clean_text)
    clean_text = _PARAMETER_RE.sub("", clean_text)

    # If truncated match occurred, strip that JSON piece and its tags
    if not invoke_matches and tool_calls:
        clean_text = _TRUNCATED_JSON_RE.sub("", clean_text)

    clean_text = _STRAY_TAGS_RE.sub("", clean_text).strip()
    return (clean_text if clean_text else None), tool_calls


def patch_dsml_response(
    response: Any,
    default_tool_name: str | None = None,
) -> bool:
    """Check and patch AstrBot LLMResponse in-place if it leaked DSML markup.

    Returns True if DSML was found and converted into tool calls.
    """
    if response is None:
        return False

    # If tool calls are already parsed, do nothing
    existing_tools = getattr(response, "tools_call_name", None)
    if existing_tools:
        return False

    # Extract text content
    text: str | None = None
    for attr in ("completion_text", "text"):
        val = getattr(response, attr, None)
        if isinstance(val, str) and val:
            text = val
            break

    if not text or not has_dsml(text):
        return False

    clean_text, tool_calls = parse_dsml_tool_calls(
        text,
        default_tool_name=default_tool_name,
    )
    if not tool_calls:
        return False

    # Patch tools_call_* fields on response
    names: list[str] = []
    args_list: list[Any] = []
    ids: list[str] = []

    for tc in tool_calls:
        func = tc.get("function", {})
        names.append(func.get("name", default_tool_name or "tool_call"))
        raw_args = func.get("arguments", "{}")
        try:
            parsed_args = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
        except Exception:
            parsed_args = raw_args
        args_list.append(parsed_args)
        ids.append(tc.get("id") or f"call_{uuid.uuid4().hex[:8]}")

    try:
        response.tools_call_name = names
        response.tools_call_args = args_list
        response.tools_call_ids = ids
        response.completion_text = clean_text or ""
        if hasattr(response, "text"):
            response.text = clean_text or ""
    except Exception:
        return False

    return True
