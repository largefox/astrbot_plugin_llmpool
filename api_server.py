"""OpenAI-compatible HTTP API server for LLM Pool.

Allows external applications (NextChat, ChatBox, Open WebUI, Cursor, etc.)
to access the LLM pool, its multi-tier failover, circuit breaker, hedging,
and KPI metrics via standard OpenAI REST API endpoints:
  - POST /v1/chat/completions (supports streaming & non-streaming)
  - GET  /v1/models
"""

from __future__ import annotations

import copy
import json
import logging
import time
import uuid
from typing import Any

from aiohttp import web

try:
    from .constants import POOL_MODEL_NAME, POOL_PROVIDER_ID
    from .dsml_parser import has_dsml, parse_dsml_tool_calls
    from .runtime import get_runtime
except ImportError:
    from constants import POOL_MODEL_NAME, POOL_PROVIDER_ID
    from dsml_parser import has_dsml, parse_dsml_tool_calls
    from runtime import get_runtime

logger = logging.getLogger("astrbot_plugin_llmpool.api_server")


def _cors_headers() -> dict[str, str]:
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "*",
    }


def _add_cors_headers(response: web.StreamResponse) -> None:
    for k, v in _cors_headers().items():
        if k not in response.headers:
            response.headers[k] = v


class AdaptedFunctionTool:
    def __init__(
        self,
        name: str,
        description: str = "",
        parameters: dict[str, Any] | None = None,
    ) -> None:
        self.name = str(name or "")
        self.description = str(description or "")
        if isinstance(parameters, dict) and parameters:
            self.parameters = dict(parameters)
        else:
            self.parameters = {"type": "object", "properties": {}}
        self.active = True
        self.handler = None
        self.is_background_task = False

    def to_openai_dict(self) -> dict[str, Any]:
        func_def: dict[str, Any] = {"name": self.name}
        if self.description:
            func_def["description"] = self.description
        func_def["parameters"] = self.parameters
        return {"type": "function", "function": func_def}

    def __getitem__(self, item: str) -> Any:
        return self.to_openai_dict()[item]

    def get(self, key: str, default: Any = None) -> Any:
        return self.to_openai_dict().get(key, default)

    def __repr__(self) -> str:
        return f"AdaptedFunctionTool(name={self.name}, description={self.description})"


class OpenAIToolSetAdapter:
    """Adapts OpenAI API tools/functions into AstrBot's ToolSet interface.

    Allows upstream providers (e.g. AstrBot's ProviderOpenAIOfficial, ProviderGemini,
    ProviderAnthropic, etc.) to recognize tools, call .empty(), attach them to the
    LLM payload, and parse returned tool_calls without error.
    """

    def __init__(
        self,
        raw_tools: list[dict[str, Any]] | None = None,
        raw_functions: list[dict[str, Any]] | None = None,
    ) -> None:
        self.tools: list[AdaptedFunctionTool] = []
        if raw_tools and isinstance(raw_tools, list):
            for t in raw_tools:
                if not isinstance(t, dict):
                    continue
                func = t.get("function") if t.get("type") == "function" else t
                if isinstance(func, dict):
                    fname = func.get("name")
                    if fname:
                        fdesc = func.get("description", "")
                        fparams = func.get("parameters")
                        self.tools.append(
                            AdaptedFunctionTool(
                                name=fname,
                                description=fdesc,
                                parameters=fparams,
                            )
                        )
        elif raw_functions and isinstance(raw_functions, list):
            # Legacy OpenAI function_calling format
            for f in raw_functions:
                if isinstance(f, dict):
                    fname = f.get("name")
                    if fname:
                        fdesc = f.get("description", "")
                        fparams = f.get("parameters")
                        self.tools.append(
                            AdaptedFunctionTool(
                                name=fname,
                                description=fdesc,
                                parameters=fparams,
                            )
                        )

    def empty(self) -> bool:
        """Check if the tool set is empty."""
        return len(self.tools) == 0

    def __len__(self) -> int:
        return len(self.tools)

    def __bool__(self) -> bool:
        return len(self.tools) > 0

    def __iter__(self):
        return iter(self.tools)

    @property
    def func_list(self) -> list[AdaptedFunctionTool]:
        return self.tools

    def names(self) -> list[str]:
        return [t.name for t in self.tools]

    def get_tool(self, name: str) -> AdaptedFunctionTool | None:
        for t in self.tools:
            if t.name == name:
                return t
        return None

    def get_func(self, name: str) -> AdaptedFunctionTool | None:
        return self.get_tool(name)

    def openai_schema(
        self, omit_empty_parameter_field: bool = False
    ) -> list[dict[str, Any]]:
        result = []
        for t in self.tools:
            d = t.to_openai_dict()
            if omit_empty_parameter_field:
                f_obj = d.get("function", {})
                params = f_obj.get("parameters", {})
                if not params or not params.get("properties"):
                    d = copy.deepcopy(d)
                    d.get("function", {}).pop("parameters", None)
            result.append(d)
        return result

    def get_func_desc_openai_style(
        self, omit_empty_parameter_field: bool = False
    ) -> list[dict[str, Any]]:
        return self.openai_schema(omit_empty_parameter_field=omit_empty_parameter_field)

    def anthropic_schema(self) -> list[dict[str, Any]]:
        result = []
        for t in self.tools:
            input_schema = (
                dict(t.parameters)
                if t.parameters
                else {"type": "object", "properties": {}}
            )
            tool_def: dict[str, Any] = {
                "name": t.name,
                "input_schema": input_schema,
            }
            if t.description:
                tool_def["description"] = t.description
            result.append(tool_def)
        return result

    def get_func_desc_anthropic_style(self) -> list[dict[str, Any]]:
        return self.anthropic_schema()

    def google_schema(self) -> dict[str, Any]:
        declarations = []
        for t in self.tools:
            d: dict[str, Any] = {"name": t.name}
            if t.description:
                d["description"] = t.description
            if t.parameters:
                d["parameters"] = t.parameters
            declarations.append(d)
        return {"function_declarations": declarations} if declarations else {}

    def get_func_desc_google_genai_style(self) -> dict[str, Any]:
        return self.google_schema()


def _parse_openai_messages(messages: list[dict[str, Any]]) -> tuple[str, list[dict[str, Any]], str | None, list[str]]:
    """Parse OpenAI format messages into prompt, history contexts, system prompt, and image urls.

    Carefully preserves tool_calls, tool_call_id, and multi-turn tool message chains.
    """
    system_parts: list[str] = []
    contexts: list[dict[str, Any]] = []
    image_urls: list[str] = []

    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").strip()
        raw_content = msg.get("content")
        tool_calls = msg.get("tool_calls")
        tool_call_id = msg.get("tool_call_id")
        name = msg.get("name")

        text_content = ""
        if isinstance(raw_content, str):
            text_content = raw_content
        elif isinstance(raw_content, list):
            for part in raw_content:
                if not isinstance(part, dict):
                    continue
                ptype = part.get("type")
                if ptype == "text":
                    text_content += str(part.get("text") or "")
                elif ptype == "image_url":
                    iu = part.get("image_url", {})
                    url = iu.get("url") if isinstance(iu, dict) else str(iu)
                    if url:
                        image_urls.append(str(url))

        if role in ("system", "developer"):
            if text_content:
                system_parts.append(text_content)
            continue

        # Construct full normalized message dict
        normalized_msg: dict[str, Any] = {"role": role}

        valid_tool_calls: list[dict[str, Any]] = []
        if tool_calls and isinstance(tool_calls, list):
            for tc in tool_calls:
                if not isinstance(tc, dict):
                    continue
                tc_id = tc.get("id") or f"call_{uuid.uuid4().hex[:8]}"
                tc_type = tc.get("type") or "function"
                func = tc.get("function")
                fname = ""
                fargs = "{}"
                if isinstance(func, dict):
                    fname = str(func.get("name") or "").strip()
                    fargs = func.get("arguments", "{}")
                elif "name" in tc:
                    fname = str(tc.get("name") or "").strip()
                    fargs = tc.get("arguments", "{}")

                if not fname:
                    continue

                if not isinstance(fargs, str):
                    fargs = json.dumps(fargs, ensure_ascii=False) if fargs is not None else "{}"

                valid_tool_calls.append({
                    "id": str(tc_id),
                    "type": str(tc_type),
                    "function": {
                        "name": fname,
                        "arguments": fargs,
                    },
                })

        if raw_content is not None or not valid_tool_calls:
            normalized_msg["content"] = text_content if text_content else (raw_content or "")
        else:
            normalized_msg["content"] = None

        if valid_tool_calls:
            normalized_msg["tool_calls"] = valid_tool_calls

        if tool_call_id:
            normalized_msg["tool_call_id"] = str(tool_call_id)
        if name:
            normalized_msg["name"] = str(name)

        contexts.append(normalized_msg)

    system_prompt = "\n\n".join(system_parts) if system_parts else None

    # Separate last user message as prompt if it is a pure user text message
    last_user_prompt = ""
    history_contexts: list[dict[str, Any]] = []
    if contexts and contexts[-1].get("role") == "user" and not contexts[-1].get("tool_calls"):
        user_c = contexts[-1].get("content")
        last_user_prompt = user_c if isinstance(user_c, str) else ""
        history_contexts = contexts[:-1]
    else:
        # Last message is tool response or assistant message
        history_contexts = contexts

    return last_user_prompt, history_contexts, system_prompt, image_urls


def _extract_tool_calls_from_response(response: Any) -> list[dict[str, Any]] | None:
    """Extract tool calls from AstrBot LLMResponse object or raw_completion."""
    # 1. Try extracting from raw_completion (OpenAI ChatCompletion structure)
    raw_comp = getattr(response, "raw_completion", None)
    if raw_comp and hasattr(raw_comp, "choices") and raw_comp.choices:
        msg = getattr(raw_comp.choices[0], "message", None)
        if msg and getattr(msg, "tool_calls", None):
            res_tcs = []
            for idx, tc in enumerate(msg.tool_calls):
                func = getattr(tc, "function", None)
                fname = str(getattr(func, "name", "") or "").strip()
                if not fname:
                    continue
                tc_dict = {
                    "index": getattr(tc, "index", idx),
                    "id": getattr(tc, "id", None) or f"call_{uuid.uuid4().hex[:8]}",
                    "type": getattr(tc, "type", "function"),
                    "function": {
                        "name": fname,
                        "arguments": getattr(func, "arguments", "{}"),
                    },
                }
                res_tcs.append(tc_dict)
            if res_tcs:
                return res_tcs

    # 2. Try extracting from streaming delta
    delta = getattr(response, "delta", None)
    if delta and getattr(delta, "tool_calls", None):
        res_tcs = []
        for idx, tc in enumerate(delta.tool_calls):
            func = getattr(tc, "function", None)
            fname = str(getattr(func, "name", "") or "").strip()
            if not fname:
                continue
            res_tcs.append({
                "index": getattr(tc, "index", idx),
                "id": getattr(tc, "id", None) or f"call_{uuid.uuid4().hex[:8]}",
                "type": getattr(tc, "type", "function"),
                "function": {
                    "name": fname,
                    "arguments": getattr(func, "arguments", "{}"),
                },
            })
        if res_tcs:
            return res_tcs

    # 3. Extract from AstrBot LLMResponse fields (tools_call_name, tools_call_args, tools_call_ids)
    names = getattr(response, "tools_call_name", []) or []
    args_ls = getattr(response, "tools_call_args", []) or []
    ids = getattr(response, "tools_call_ids", []) or []

    if names:
        res_tcs = []
        for i, name in enumerate(names):
            fname = str(name or "").strip()
            if not fname:
                continue
            call_id = ids[i] if i < len(ids) and ids[i] else f"call_{uuid.uuid4().hex[:8]}"
            arg = args_ls[i] if i < len(args_ls) else {}
            arg_str = json.dumps(arg, ensure_ascii=False) if isinstance(arg, dict) else str(arg or "{}")
            res_tcs.append({
                "index": i,
                "id": call_id,
                "type": "function",
                "function": {
                    "name": fname,
                    "arguments": arg_str,
                },
            })
        return res_tcs or None

    # 4. Fallback: Parse DSML markup leaked in completion_text/text
    resp_text: str | None = None
    for attr in ("completion_text", "text"):
        val = getattr(response, attr, None)
        if isinstance(val, str) and val:
            resp_text = val
            break
    if resp_text and has_dsml(resp_text):
        _, dsml_tcs = parse_dsml_tool_calls(resp_text)
        if dsml_tcs:
            return dsml_tcs

    return None


def _make_chat_completion(
    request_id: str,
    model: str,
    text: str | None,
    created_time: int,
    prompt_len: int = 0,
    tool_calls: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    comp_len = len(text or "")
    message_obj: dict[str, Any] = {
        "role": "assistant",
        "content": text if text is not None else (None if tool_calls else ""),
    }
    finish_reason = "tool_calls" if tool_calls else "stop"
    if tool_calls:
        message_obj["tool_calls"] = tool_calls

    return {
        "id": f"chatcmpl-{request_id}",
        "object": "chat.completion",
        "created": created_time,
        "model": model,
        "choices": [
            {
                "index": 0,
                "message": message_obj,
                "finish_reason": finish_reason,
            }
        ],
        "usage": {
            "prompt_tokens": max(1, prompt_len // 4),
            "completion_tokens": max(1, comp_len // 4) if comp_len else 0,
            "total_tokens": max(1, (prompt_len + comp_len) // 4),
        },
    }


def _make_chat_chunk(
    request_id: str,
    model: str,
    delta_text: str | None,
    created_time: int,
    finish_reason: str | None = None,
    tool_calls: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    delta: dict[str, Any] = {}
    if tool_calls:
        delta["tool_calls"] = tool_calls
    elif delta_text:
        delta["content"] = delta_text
    elif finish_reason is None:
        delta["role"] = "assistant"

    return {
        "id": f"chatcmpl-{request_id}",
        "object": "chat.completion.chunk",
        "created": created_time,
        "model": model,
        "choices": [
            {
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason,
            }
        ],
    }


class APIServer:
    """Manages the lifecycle of an aiohttp web server exposing OpenAI endpoints."""

    def __init__(self, context: Any, api_key: str = "") -> None:
        self.context = context
        self.api_key = api_key.strip()
        self.runner: web.AppRunner | None = None
        self.site: web.TCPSite | None = None
        self.host: str = "0.0.0.0"
        self.port: int = 5120

    def _get_provider_instance(self, requested_model: str | None = None) -> Any:
        manager = getattr(self.context, "provider_manager", None)
        inst_map = getattr(manager, "inst_map", {}) if manager else {}

        target_provider_id = POOL_PROVIDER_ID
        if requested_model:
            try:
                try:
                    from .lifecycle import resolve_dedicated_pools
                except ImportError:
                    from lifecycle import resolve_dedicated_pools
                _, plugin_config = get_runtime()
                for p in resolve_dedicated_pools(plugin_config):
                    if p.get("model_name") == requested_model or p.get("id") == requested_model:
                        target_provider_id = p.get("id")
                        break
            except Exception:
                pass

        prov = inst_map.get(target_provider_id)
        if prov is not None:
            return prov

        # Search for any registered pool provider
        if isinstance(inst_map, dict):
            for p in inst_map.values():
                if getattr(p, "_llm_pool_owned", False):
                    return p

        # Fallback instantiate
        try:
            try:
                from .providers import ProviderLLMPool
            except ImportError:
                from providers import ProviderLLMPool
            return ProviderLLMPool(
                provider_config={
                    "id": target_provider_id,
                    "type": "llm_pool",
                    "model": requested_model or POOL_MODEL_NAME,
                }
            )
        except Exception as exc:
            logger.error("Failed to instantiate fallback ProviderLLMPool: %s", exc)
            raise RuntimeError(f"模型池 Provider 不可用: {exc}") from exc

    def _get_available_models(self) -> list[str]:
        models = [POOL_MODEL_NAME, "llm-pool"]
        try:
            try:
                from .lifecycle import resolve_dedicated_pools
            except ImportError:
                from lifecycle import resolve_dedicated_pools
            _, plugin_config = get_runtime()
            for p in resolve_dedicated_pools(plugin_config):
                mname = p.get("model_name")
                if mname and mname not in models:
                    models.append(mname)
        except Exception:
            pass
        return models

    @web.middleware
    async def middleware(self, request: web.Request, handler: Any) -> web.StreamResponse:
        # 1. Handle CORS preflight
        if request.method == "OPTIONS":
            resp = web.Response(status=204)
            _add_cors_headers(resp)
            return resp

        # 2. Authentication check (skip for health probes)
        if self.api_key and request.path not in ("/", "/health", "/v1/health"):
            auth = request.headers.get("Authorization", "").strip()
            bearer_prefix = "Bearer "
            token = auth[len(bearer_prefix):].strip() if auth.startswith(bearer_prefix) else auth
            if not token:
                token = request.headers.get("api-key", "").strip() or request.headers.get("x-api-key", "").strip()
            if token != self.api_key:
                err_body = {
                    "error": {
                        "message": "Incorrect or missing API key in Authorization header.",
                        "type": "invalid_request_error",
                        "param": None,
                        "code": "invalid_api_key",
                    }
                }
                resp = web.json_response(err_body, status=401)
                _add_cors_headers(resp)
                return resp

        try:
            response = await handler(request)
        except web.HTTPException as ex:
            _add_cors_headers(ex)
            raise
        except Exception as exc:
            logger.exception("Error handling %s: %s", request.path, exc)
            err_body = {
                "error": {
                    "message": str(exc),
                    "type": "api_error",
                    "param": None,
                    "code": "internal_error",
                }
            }
            resp = web.json_response(err_body, status=500)
            _add_cors_headers(resp)
            return resp

        _add_cors_headers(response)
        return response

    async def handle_models(self, request: web.Request) -> web.Response:
        models = self._get_available_models()
        data = [
            {
                "id": m,
                "object": "model",
                "created": 1700000000,
                "owned_by": "llm-pool",
                "permission": [],
                "root": m,
                "parent": None,
            }
            for m in models
        ]
        return web.json_response({"object": "list", "data": data})

    async def handle_chat_completions(self, request: web.Request) -> web.StreamResponse:
        try:
            raw_body = await request.read()
            if not raw_body:
                return web.json_response(
                    {
                        "error": {
                            "message": "Request body must not be empty",
                            "type": "invalid_request_error",
                            "param": None,
                            "code": "empty_body",
                        }
                    },
                    status=400,
                )
            encoding = request.charset or "utf-8"
            if encoding.lower() in ("utf-8", "utf8"):
                encoding = "utf-8-sig"
            text_body = raw_body.decode(encoding, errors="replace")
            body = json.loads(text_body)
        except web.HTTPRequestEntityTooLarge as exc:
            logger.warning("Request payload too large (max %s bytes): %s", exc.max_size, exc)
            return web.json_response(
                {
                    "error": {
                        "message": f"Request payload exceeds maximum allowed size ({exc.max_size} bytes)",
                        "type": "invalid_request_error",
                        "param": None,
                        "code": "payload_too_large",
                    }
                },
                status=413,
            )
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            logger.warning("Invalid JSON payload in request body: %s", exc)
            return web.json_response(
                {
                    "error": {
                        "message": f"Invalid JSON payload in request body: {exc}",
                        "type": "invalid_request_error",
                        "param": None,
                        "code": "bad_json",
                    }
                },
                status=400,
            )
        except Exception as exc:
            logger.exception("Unexpected error parsing request body: %s", exc)
            return web.json_response(
                {
                    "error": {
                        "message": f"Failed to parse request body: {exc}",
                        "type": "invalid_request_error",
                        "param": None,
                        "code": "bad_request",
                    }
                },
                status=400,
            )

        if not isinstance(body, dict):
            return web.json_response(
                {
                    "error": {
                        "message": "Request body must be a JSON object",
                        "type": "invalid_request_error",
                        "param": None,
                        "code": "bad_request",
                    }
                },
                status=400,
            )

        messages = body.get("messages", [])
        if not isinstance(messages, list) or not messages:
            return web.json_response(
                {
                    "error": {
                        "message": "'messages' array is required and must not be empty",
                        "type": "invalid_request_error",
                        "param": "messages",
                        "code": "missing_required_parameter",
                    }
                },
                status=400,
            )

        requested_model = str(body.get("model") or POOL_MODEL_NAME).strip()
        stream = bool(body.get("stream", False))
        req_id = uuid.uuid4().hex[:12]
        created_time = int(time.time())

        # Extract tools & tool_choice
        tools_payload = body.get("tools")
        functions_payload = body.get("functions")
        tool_choice = body.get("tool_choice", "auto")
        if isinstance(tool_choice, dict):
            tc_func = tool_choice.get("function")
            tc_name = ""
            if isinstance(tc_func, dict):
                tc_name = str(tc_func.get("name") or "").strip()
            elif "name" in tool_choice:
                tc_name = str(tool_choice.get("name") or "").strip()
            if not tc_name:
                tool_choice = "auto"

        func_tool = (
            OpenAIToolSetAdapter(raw_tools=tools_payload, raw_functions=functions_payload)
            if (tools_payload or functions_payload)
            else None
        )
        if func_tool is not None and func_tool.empty():
            func_tool = None

        prompt, history_contexts, system_prompt, image_urls = _parse_openai_messages(messages)
        provider = self._get_provider_instance(requested_model)

        # Extract optional generation parameters
        extra_kwargs: dict[str, Any] = {}
        if "temperature" in body and body["temperature"] is not None:
            extra_kwargs["temperature"] = body["temperature"]
        if "top_p" in body and body["top_p"] is not None:
            extra_kwargs["top_p"] = body["top_p"]
        if "max_tokens" in body and body["max_tokens"] is not None:
            extra_kwargs["max_tokens"] = body["max_tokens"]
        elif "max_completion_tokens" in body and body["max_completion_tokens"] is not None:
            extra_kwargs["max_tokens"] = body["max_completion_tokens"]

        # 1. Non-streaming completion
        if not stream:
            try:
                response = await provider.text_chat(
                    prompt=prompt,
                    contexts=history_contexts,
                    system_prompt=system_prompt,
                    image_urls=image_urls or None,
                    model=requested_model,
                    func_tool=func_tool,
                    tool_choice=tool_choice,
                    **extra_kwargs,
                )
                comp_text = None
                for attr in ("completion_text", "text"):
                    val = getattr(response, attr, None)
                    if isinstance(val, str) and val:
                        comp_text = val
                        break
                tool_calls = _extract_tool_calls_from_response(response)
                if tool_calls and comp_text and has_dsml(comp_text):
                    clean_txt, _ = parse_dsml_tool_calls(comp_text)
                    comp_text = clean_txt
            except Exception as exc:
                logger.error("text_chat failed: %s", exc)
                return web.json_response(
                    {
                        "error": {
                            "message": str(exc),
                            "type": "api_error",
                            "param": None,
                            "code": "provider_error",
                        }
                    },
                    status=502,
                )

            data = _make_chat_completion(
                request_id=req_id,
                model=requested_model,
                text=comp_text if comp_text or not tool_calls else None,
                created_time=created_time,
                prompt_len=len(prompt),
                tool_calls=tool_calls,
            )
            if not tool_calls and not comp_text:
                logger.error("text_chat returned empty output for model=%s", requested_model)
                return web.json_response(
                    {
                        "error": {
                            "message": "All upstream model providers returned an empty response. "
                            "Check the model pool configuration, provider API keys, and the AstrBot log for details.",
                            "type": "api_error",
                            "param": None,
                            "code": "empty_completion",
                        }
                    },
                    status=502,
                )
            return web.json_response(data)

        # 2. Streaming completion (SSE)
        # Buffer until the first chunk with real content so that a total upstream
        # failure can still be reported as a proper HTTP error (VS Code surfaces
        # those messages, while an empty SSE stream only yields "no choices").
        #
        # IMPORTANT: AstrBot provider sources reuse and mutate a single
        # LLMResponse object across yields (openai_source assigns
        # llm_response.completion_text before every yield). Chunk objects must
        # therefore be SNAPSHOT into plain text immediately - buffering the
        # object references and reading them later re-reads the last-mutated
        # text for every buffered chunk, which produces the duplicated
        # "TheTheThe..." output.
        gen = provider.text_chat_stream(
            prompt=prompt,
            contexts=history_contexts,
            system_prompt=system_prompt,
            image_urls=image_urls or None,
            model=requested_model,
            func_tool=func_tool,
            tool_choice=tool_choice,
            **extra_kwargs,
        )

        class _Snapshot:
            __slots__ = ("text", "tool_calls", "is_chunk")

            def __init__(
                self,
                text: str | None,
                tool_calls: list[dict[str, Any]] | None,
                is_chunk: bool,
            ) -> None:
                self.text = text
                self.tool_calls = tool_calls
                self.is_chunk = is_chunk

        def _snapshot(chunk: Any) -> _Snapshot:
            text: str | None = None
            for attr in ("completion_text", "text"):
                val = getattr(chunk, attr, None)
                if isinstance(val, str) and val:
                    text = val
                    break
            if text is None and isinstance(chunk, str) and chunk:
                text = chunk
            tcs = _extract_tool_calls_from_response(chunk)
            if not tcs and text and has_dsml(text):
                clean_t, dsml_tcs = parse_dsml_tool_calls(text)
                if dsml_tcs:
                    tcs = dsml_tcs
                    text = clean_t
            return _Snapshot(
                text=text,
                tool_calls=tcs,
                is_chunk=bool(getattr(chunk, "is_chunk", True)),
            )

        buffered: list[_Snapshot] = []
        first_snapshot: _Snapshot | None = None
        try:
            while True:
                try:
                    chunk = await gen.__anext__()
                except StopAsyncIteration:
                    break
                snap = _snapshot(chunk)
                buffered.append(snap)
                if snap.tool_calls or snap.text:
                    first_snapshot = snap
                    break
        except Exception as exc:
            logger.error("text_chat_stream failed before first chunk: %s", exc)
            aclose = getattr(gen, "aclose", None)
            if aclose is not None:
                try:
                    await aclose()
                except Exception:
                    pass
            return web.json_response(
                {
                    "error": {
                        "message": f"All upstream model providers failed: {exc}",
                        "type": "api_error",
                        "param": None,
                        "code": "provider_error",
                    }
                },
                status=502,
            )

        if not buffered or first_snapshot is None:
            aclose = getattr(gen, "aclose", None)
            if aclose is not None:
                try:
                    await aclose()
                except Exception:
                    pass
            logger.error("text_chat_stream produced no content for model=%s", requested_model)
            return web.json_response(
                {
                    "error": {
                        "message": "All upstream model providers returned an empty response. "
                        "Check the model pool configuration, provider API keys, and the AstrBot log for details.",
                        "type": "api_error",
                        "param": None,
                        "code": "empty_completion",
                    }
                },
                status=502,
            )

        sse_resp = web.StreamResponse(
            status=200,
            headers={
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )
        _add_cors_headers(sse_resp)
        await sse_resp.prepare(request)

        # Send initial chunk
        init_chunk = _make_chat_chunk(req_id, requested_model, None, created_time)
        await sse_resp.write(f"data: {json.dumps(init_chunk, ensure_ascii=False)}\n\n".encode("utf-8"))

        stream_tool_calls: list[dict[str, Any]] | None = None
        stream_comp_len = 0
        streamed_text = ""
        emitted_tool_sig: str | None = None
        dsml_stream_buf: list[str] = []
        is_buffering_dsml = False

        async def _emit(snap: _Snapshot) -> None:
            nonlocal stream_tool_calls, stream_comp_len, streamed_text, emitted_tool_sig, is_buffering_dsml

            chunk_text = snap.text

            # Upstream text may arrive in three different shapes:
            #   1. incremental delta          ("Hel", "lo")        -> send as-is
            #   2. cumulative snapshot        ("Hel", "Hello")     -> send only the new tail
            #   3. aggregate final response   ("Hello world")      -> send only the new tail
            # Compare against everything already streamed and emit only the
            # portion the client has not received yet, so chunk 2/3 never repeat
            # earlier characters.
            if chunk_text:
                if streamed_text:
                    if chunk_text == streamed_text:
                        chunk_text = None
                    elif chunk_text.startswith(streamed_text):
                        chunk_text = chunk_text[len(streamed_text):]
                    elif not snap.is_chunk:
                        # Final aggregate that does not start with what we sent
                        # (e.g. upstream rewrote the prefix): skip it, the user
                        # already received the streamed version.
                        chunk_text = None

            if chunk_text:
                if is_buffering_dsml or has_dsml(chunk_text):
                    is_buffering_dsml = True
                    dsml_stream_buf.append(chunk_text)
                    chunk_text = None

            if chunk_text:
                streamed_text += chunk_text
                stream_comp_len += len(chunk_text)
                c_data = _make_chat_chunk(req_id, requested_model, chunk_text, created_time)
                await sse_resp.write(f"data: {json.dumps(c_data, ensure_ascii=False)}\n\n".encode("utf-8"))

            chunk_tool_calls = snap.tool_calls
            if chunk_tool_calls:
                sig = json.dumps(chunk_tool_calls, sort_keys=True, ensure_ascii=False)
                if sig != emitted_tool_sig:
                    emitted_tool_sig = sig
                    stream_tool_calls = chunk_tool_calls
                    c_data = _make_chat_chunk(
                        req_id,
                        requested_model,
                        None,
                        created_time,
                        tool_calls=chunk_tool_calls,
                    )
                    await sse_resp.write(f"data: {json.dumps(c_data, ensure_ascii=False)}\n\n".encode("utf-8"))

        try:
            for snap in buffered:
                await _emit(snap)

            async for chunk in gen:
                await _emit(_snapshot(chunk))

            if dsml_stream_buf:
                full_dsml_text = "".join(dsml_stream_buf)
                clean_pref, parsed_dsml_tcs = parse_dsml_tool_calls(full_dsml_text)
                if clean_pref:
                    streamed_text += clean_pref
                    stream_comp_len += len(clean_pref)
                    c_data = _make_chat_chunk(req_id, requested_model, clean_pref, created_time)
                    await sse_resp.write(f"data: {json.dumps(c_data, ensure_ascii=False)}\n\n".encode("utf-8"))
                if parsed_dsml_tcs:
                    stream_tool_calls = parsed_dsml_tcs
                    c_data = _make_chat_chunk(
                        req_id,
                        requested_model,
                        None,
                        created_time,
                        tool_calls=parsed_dsml_tcs,
                    )
                    await sse_resp.write(f"data: {json.dumps(c_data, ensure_ascii=False)}\n\n".encode("utf-8"))
                elif not clean_pref:
                    streamed_text += full_dsml_text
                    stream_comp_len += len(full_dsml_text)
                    c_data = _make_chat_chunk(req_id, requested_model, full_dsml_text, created_time)
                    await sse_resp.write(f"data: {json.dumps(c_data, ensure_ascii=False)}\n\n".encode("utf-8"))

            # Send terminal chunk
            finish_reason = "tool_calls" if stream_tool_calls else "stop"
            stop_chunk = _make_chat_chunk(req_id, requested_model, None, created_time, finish_reason=finish_reason)
            await sse_resp.write(f"data: {json.dumps(stop_chunk, ensure_ascii=False)}\n\n".encode("utf-8"))

            stream_options = body.get("stream_options")
            if isinstance(stream_options, dict) and stream_options.get("include_usage"):
                usage_chunk = {
                    "id": f"chatcmpl-{req_id}",
                    "object": "chat.completion.chunk",
                    "created": created_time,
                    "model": requested_model,
                    "choices": [],
                    "usage": {
                        "prompt_tokens": max(1, len(prompt) // 4),
                        "completion_tokens": max(1, stream_comp_len // 4) if stream_comp_len else 0,
                        "total_tokens": max(1, (len(prompt) + stream_comp_len) // 4),
                    },
                }
                await sse_resp.write(f"data: {json.dumps(usage_chunk, ensure_ascii=False)}\n\n".encode("utf-8"))

            await sse_resp.write(b"data: [DONE]\n\n")
        except Exception as exc:
            logger.error("text_chat_stream failed: %s", exc)
            err_chunk = {
                "error": {
                    "message": str(exc),
                    "type": "api_error",
                    "code": "stream_error",
                }
            }
            try:
                await sse_resp.write(f"data: {json.dumps(err_chunk, ensure_ascii=False)}\n\n".encode("utf-8"))
            except Exception:
                pass
        finally:
            await sse_resp.write_eof()

        return sse_resp

    async def handle_health(self, request: web.Request) -> web.Response:
        return web.json_response({
            "status": "ok",
            "service": "llm-pool-openai-api",
            "models": self._get_available_models(),
        })

    def create_app(self) -> web.Application:
        app = web.Application(
            middlewares=[self.middleware],
            client_max_size=100 * 1024 * 1024,
        )
        # Register routes
        app.router.add_get("/", self.handle_health)
        app.router.add_get("/health", self.handle_health)
        app.router.add_get("/v1/health", self.handle_health)
        app.router.add_get("/v1/models", self.handle_models)
        app.router.add_get("/models", self.handle_models)
        app.router.add_post("/v1/chat/completions", self.handle_chat_completions)
        app.router.add_post("/chat/completions", self.handle_chat_completions)

        # CORS preflight options routes
        for path in ("/", "/health", "/v1/health", "/v1/models", "/models", "/v1/chat/completions", "/chat/completions"):
            app.router.add_options(path, self._handle_options)

        return app

    async def _handle_options(self, request: web.Request) -> web.Response:
        resp = web.Response(status=204)
        _add_cors_headers(resp)
        return resp

    async def start(self, host: str = "0.0.0.0", port: int = 5120) -> None:
        await self.stop()
        self.host = host
        self.port = port
        app = self.create_app()
        self.runner = web.AppRunner(app, access_log=None)
        await self.runner.setup()
        self.site = web.TCPSite(self.runner, host=self.host, port=self.port)
        await self.site.start()
        logger.info("LLM Pool OpenAI-compatible API server started at http://%s:%d/v1", self.host, self.port)

    async def stop(self) -> None:
        if self.site:
            try:
                await self.site.stop()
            except Exception as exc:
                logger.debug("Error stopping TCPSite: %s", exc)
            self.site = None

        if self.runner:
            try:
                await self.runner.cleanup()
            except Exception as exc:
                logger.debug("Error cleaning up AppRunner: %s", exc)
            self.runner = None
