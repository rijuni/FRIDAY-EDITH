import json
import asyncio
from typing import AsyncGenerator, Dict, List, Optional, Tuple

import httpx

from app.core.config import settings
from app.core.errors import (
    ProviderAuthenticationException,
    ProviderConfigurationException,
    ProviderModelException,
    ProviderRateLimitException,
    ProviderTimeoutException,
    ProviderUnavailableException,
)
from app.providers.base import BaseProvider, NormalizedChunk, ProviderCapabilities


def _messages_for_provider(messages: List[Dict[str, str]]) -> Tuple[List[Dict[str, str]], List[str]]:
    """Separate system-like instructions from user-visible conversation turns."""
    conversation: List[Dict[str, str]] = []
    instructions: List[str] = []
    for message in messages:
        role = message.get("role", "")
        content = message.get("content", "")
        if role in {"system", "developer"}:
            instructions.append(content)
        elif role in {"user", "assistant"}:
            conversation.append({"role": role, "content": content})
        elif role == "tool":
            # Tool output is untrusted context. No client supplied tool call is executed.
            conversation.append({"role": "user", "content": f"[Tool result]\n{content}"})
    return conversation, instructions


def _safe_error_hint(body_text: str) -> str:
    """Extract only sanitized upstream error keywords without reflecting keys."""
    if not body_text:
        return ""
    return body_text[:600].lower()


def classify_http_status_error(provider_name: str, model_id: str, status_code: int, body_text: str = "") -> None:
    """Map upstream HTTP failure status codes to typed provider exceptions without exposing credentials."""
    hint = _safe_error_hint(body_text)
    if status_code in (401, 403):
        raise ProviderAuthenticationException(provider_name)
    if status_code == 429 or (
        status_code == 400
        and ("credit balance" in hint or "insufficient_quota" in hint or "quota" in hint or "billing" in hint)
    ):
        raise ProviderRateLimitException(provider_name)
    if status_code == 404 or (
        status_code == 400
        and ("model" in hint or "not found" in hint or "not supported" in hint or "invalid argument" in hint)
    ):
        raise ProviderModelException(provider_name, model_id)
    if status_code == 400 and ("api key" in hint or "api_key_invalid" in hint or "invalid x-api-key" in hint):
        raise ProviderAuthenticationException(provider_name)
    raise ProviderUnavailableException(provider_name)


class HttpProvider(BaseProvider):
    provider_name = "provider"

    def __init__(self, model_id: str):
        super().__init__(model_id)

    def count_tokens(self, text: str) -> int:
        return max(1, (len(text) + 3) // 4)

    def _raise_for_http_status(self, status_code: int, body_text: str = "") -> None:
        classify_http_status_error(self.provider_name, self.model_id, status_code, body_text)

    def _classify_stream_error(self, error_obj: object) -> None:
        text = json.dumps(error_obj).lower() if isinstance(error_obj, dict) else str(error_obj).lower()
        if any(tok in text for tok in ("auth", "invalid_api_key", "permission", "unauthorized", "api key")):
            raise ProviderAuthenticationException(self.provider_name)
        if any(tok in text for tok in ("rate_limit", "rate limit", "quota", "overloaded", "resource_exhausted")):
            raise ProviderRateLimitException(self.provider_name)
        if "model" in text and ("not_found" in text or "not found" in text or "unsupported" in text):
            raise ProviderModelException(self.provider_name, self.model_id)
        raise ProviderUnavailableException(self.provider_name)

    async def _open_stream(self, url: str, headers: Dict[str, str], payload: Dict):
        client = httpx.AsyncClient(timeout=httpx.Timeout(settings.PROVIDER_REQUEST_TIMEOUT_SECONDS, connect=10.0))
        request = client.build_request("POST", url, headers=headers, json=payload)
        try:
            response = await client.send(request, stream=True)
        except asyncio.CancelledError:
            await client.aclose()
            raise
        except httpx.TimeoutException as exc:
            await client.aclose()
            raise ProviderTimeoutException(self.provider_name) from exc
        except httpx.HTTPError as exc:
            await client.aclose()
            raise ProviderUnavailableException(self.provider_name) from exc

        if response.status_code >= 400:
            err_body = ""
            try:
                if hasattr(response, "aread"):
                    raw_bytes = await response.aread()
                    err_body = raw_bytes.decode("utf-8", errors="ignore")[:600]
            except Exception:
                err_body = ""
            finally:
                await response.aclose()
                await client.aclose()
            self._raise_for_http_status(response.status_code, err_body)
        return client, response

    async def _read_sse(self, response: httpx.Response) -> AsyncGenerator[Dict, None]:
        async for line in response.aiter_lines():
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if not data or data == "[DONE]":
                continue
            try:
                value = json.loads(data)
            except json.JSONDecodeError:
                continue
            if isinstance(value, dict):
                yield value


class OpenAIProvider(HttpProvider):
    provider_name = "openai"

    async def generate_stream(self, messages, system_prompt="", temperature=0.7, max_tokens=4096, api_key=None):
        effective_key = api_key or settings.OPENAI_API_KEY
        if not effective_key:
            raise ProviderConfigurationException(self.provider_name)
        turns, instructions = _messages_for_provider(messages)
        full_instructions = "\n\n".join([system_prompt, *instructions]).strip()
        is_reasoning_or_gpt5 = self.model_id.lower().startswith(("gpt-5", "o1", "o3", "o4"))

        payload: Dict = {
            "model": self.model_id,
            "messages": ([{"role": "system", "content": full_instructions}] if full_instructions else []) + turns,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if is_reasoning_or_gpt5:
            payload["max_completion_tokens"] = max_tokens
        else:
            payload["max_tokens"] = max_tokens
            payload["temperature"] = temperature

        client, response = await self._open_stream(
            "https://api.openai.com/v1/chat/completions",
            {"Authorization": f"Bearer {effective_key}", "Content-Type": "application/json"},
            payload,
        )
        usage_meta: Dict[str, int] = {}
        try:
            async for frame in self._read_sse(response):
                if frame.get("error"):
                    self._classify_stream_error(frame["error"])
                if isinstance(frame.get("usage"), dict):
                    u = frame["usage"]
                    if isinstance(u.get("prompt_tokens"), int):
                        usage_meta["prompt_tokens"] = u["prompt_tokens"]
                    if isinstance(u.get("completion_tokens"), int):
                        usage_meta["completion_tokens"] = u["completion_tokens"]
                    if isinstance(u.get("total_tokens"), int):
                        usage_meta["total_tokens"] = u["total_tokens"]
                delta = ((frame.get("choices") or [{}])[0].get("delta") or {}).get("content")
                if isinstance(delta, str) and delta:
                    yield NormalizedChunk(event="chunk", text=delta, metadata={"provider": self.provider_name})
            yield NormalizedChunk(event="done", metadata={"provider": self.provider_name, **usage_meta})
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutException(self.provider_name) from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailableException(self.provider_name) from exc
        finally:
            await response.aclose()
            await client.aclose()


class AnthropicProvider(HttpProvider):
    provider_name = "anthropic"

    async def generate_stream(self, messages, system_prompt="", temperature=0.7, max_tokens=4096, api_key=None):
        effective_key = api_key or settings.ANTHROPIC_API_KEY
        if not effective_key:
            raise ProviderConfigurationException(self.provider_name)
        turns, instructions = _messages_for_provider(messages)
        full_instructions = "\n\n".join([system_prompt, *instructions]).strip()
        payload: Dict = {
            "model": self.model_id,
            "messages": turns,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "stream": True,
        }
        if full_instructions:
            payload["system"] = full_instructions
        client, response = await self._open_stream(
            "https://api.anthropic.com/v1/messages",
            {
                "x-api-key": effective_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            payload,
        )
        prompt_tokens: Optional[int] = None
        completion_tokens: Optional[int] = None
        try:
            async for frame in self._read_sse(response):
                if frame.get("type") == "error" or frame.get("error"):
                    self._classify_stream_error(frame.get("error") or frame)
                frame_type = frame.get("type")
                if frame_type == "message_start":
                    msg_usage = (frame.get("message") or {}).get("usage") or {}
                    if isinstance(msg_usage.get("input_tokens"), int):
                        prompt_tokens = msg_usage["input_tokens"]
                elif frame_type == "message_delta":
                    delta_usage = frame.get("usage") or {}
                    if isinstance(delta_usage.get("output_tokens"), int):
                        completion_tokens = delta_usage["output_tokens"]
                elif frame_type == "content_block_delta":
                    delta = frame.get("delta") or {}
                    if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str) and delta["text"]:
                        yield NormalizedChunk(event="chunk", text=delta["text"], metadata={"provider": self.provider_name})

            usage_meta: Dict[str, int] = {}
            if prompt_tokens is not None:
                usage_meta["prompt_tokens"] = prompt_tokens
            if completion_tokens is not None:
                usage_meta["completion_tokens"] = completion_tokens
            if prompt_tokens is not None or completion_tokens is not None:
                usage_meta["total_tokens"] = (prompt_tokens or 0) + (completion_tokens or 0)

            yield NormalizedChunk(event="done", metadata={"provider": self.provider_name, **usage_meta})
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutException(self.provider_name) from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailableException(self.provider_name) from exc
        finally:
            await response.aclose()
            await client.aclose()


class GeminiProvider(HttpProvider):
    provider_name = "gemini"

    @property
    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(streaming=True, is_mock=False)

    async def generate_stream(self, messages, system_prompt="", temperature=0.7, max_tokens=4096, api_key=None):
        effective_key = api_key or settings.GEMINI_API_KEY
        if not effective_key:
            raise ProviderConfigurationException(self.provider_name)
        turns, instructions = _messages_for_provider(messages)
        full_instructions = "\n\n".join([system_prompt, *instructions]).strip()
        payload: Dict = {
            "contents": [
                {"role": "model" if turn["role"] == "assistant" else "user", "parts": [{"text": turn["content"]}]}
                for turn in turns
            ],
            "generationConfig": {"temperature": temperature, "maxOutputTokens": max_tokens},
        }
        if full_instructions:
            payload["systemInstruction"] = {"parts": [{"text": full_instructions}]}

        url = f"https://generativelanguage.googleapis.com/v1beta/models/{self.model_id}:streamGenerateContent?alt=sse"
        client, response = await self._open_stream(
            url,
            {"x-goog-api-key": effective_key, "content-type": "application/json"},
            payload,
        )
        usage_meta: Dict[str, int] = {}
        try:
            async for frame in self._read_sse(response):
                if frame.get("error"):
                    self._classify_stream_error(frame["error"])
                if isinstance(frame.get("usageMetadata"), dict):
                    um = frame["usageMetadata"]
                    if isinstance(um.get("promptTokenCount"), int):
                        usage_meta["prompt_tokens"] = um["promptTokenCount"]
                    if isinstance(um.get("candidatesTokenCount"), int):
                        usage_meta["completion_tokens"] = um["candidatesTokenCount"]
                    if isinstance(um.get("totalTokenCount"), int):
                        usage_meta["total_tokens"] = um["totalTokenCount"]
                for candidate in frame.get("candidates", []):
                    for part in (candidate.get("content") or {}).get("parts", []):
                        text = part.get("text")
                        if isinstance(text, str) and text:
                            yield NormalizedChunk(event="chunk", text=text, metadata={"provider": self.provider_name})
            yield NormalizedChunk(event="done", metadata={"provider": self.provider_name, **usage_meta})
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutException(self.provider_name) from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailableException(self.provider_name) from exc
        finally:
            await response.aclose()
            await client.aclose()
