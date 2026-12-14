import hashlib
import math
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

import httpx

from app.core.config import settings
from app.core.errors import (
    ProviderAuthenticationException,
    ProviderConfigurationException,
    ProviderEmbeddingUnsupportedException,
    ProviderRateLimitException,
    ProviderTimeoutException,
    ProviderUnavailableException,
)
from app.providers.http_providers import classify_http_status_error

EMBEDDING_CAPABLE_PROVIDERS = ("gemini", "openai")

EMBEDDING_MODELS_BY_PROVIDER: Dict[str, List[str]] = {
    "gemini": ["gemini-embedding-001", "gemini-embedding-2", "gemini-embedding-2-preview"],
    "openai": ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"],
}

CHAT_ONLY_PROVIDERS = {"anthropic"}
VALID_TASK_TYPES = {"RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY", "SEMANTIC_SIMILARITY"}
DEFAULT_GEMINI_BATCH_SIZE = 50
DEFAULT_OPENAI_BATCH_SIZE = 64


@dataclass
class EmbeddingResult:
    vectors: List[List[float]]
    provider: str
    model: str
    dimensions: int
    is_mock: bool = False


def validate_embedding_model_support(provider: str, model_id: str) -> None:
    """Ensure neither a chat-only provider nor a chat-generation model is silently used for embeddings."""
    prov = (provider or "").strip().lower()
    if prov in CHAT_ONLY_PROVIDERS or prov not in EMBEDDING_MODELS_BY_PROVIDER:
        raise ProviderEmbeddingUnsupportedException(
            prov or "unknown",
            f"Provider '{prov}' does not support text embeddings. Use a compatible provider (gemini or openai).",
        )
    allowed = EMBEDDING_MODELS_BY_PROVIDER[prov]
    norm_model = (model_id or "").strip()
    if not norm_model or norm_model not in allowed:
        raise ProviderEmbeddingUnsupportedException(
            norm_model or prov,
            f"Model '{norm_model}' is not a supported embedding model for '{prov}'. Supported: {', '.join(allowed)}.",
        )


def _infer_embedding_provider(model_id: str) -> Optional[str]:
    norm = (model_id or "").strip()
    for prov, models in EMBEDDING_MODELS_BY_PROVIDER.items():
        if norm in models:
            return prov
    low = norm.lower()
    if low.startswith(("claude", "gpt-", "o1", "o3", "o4", "gemini-2.", "gemini-3.")):
        raise ProviderEmbeddingUnsupportedException(
            norm,
            f"'{norm}' is a chat-generation model and does not support embeddings.",
        )
    if "embedding" in low and "gemini" in low:
        return "gemini"
    if "embedding" in low:
        return "openai"
    return None


def _l2_normalize(values: List[float]) -> List[float]:
    norm = math.sqrt(sum(v * v for v in values))
    if norm <= 0.0:
        return values
    return [v / norm for v in values]


class BaseEmbeddingProvider:
    provider_name = "base"

    def __init__(self, model_id: str):
        self.model_id = model_id

    async def embed_texts(
        self,
        texts: List[str],
        *,
        task_type: str = "RETRIEVAL_DOCUMENT",
        api_key: Optional[str] = None,
    ) -> EmbeddingResult:
        raise NotImplementedError


class GeminiEmbeddingProvider(BaseEmbeddingProvider):
    provider_name = "gemini"

    async def embed_texts(
        self,
        texts: List[str],
        *,
        task_type: str = "RETRIEVAL_DOCUMENT",
        api_key: Optional[str] = None,
    ) -> EmbeddingResult:
        effective_key = api_key or settings.GEMINI_API_KEY
        if not effective_key:
            raise ProviderConfigurationException(self.provider_name)
        validate_embedding_model_support(self.provider_name, self.model_id)

        mapped_task = task_type if task_type in VALID_TASK_TYPES else "RETRIEVAL_DOCUMENT"
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{self.model_id}:batchEmbedContents"
        headers = {"x-goog-api-key": effective_key, "content-type": "application/json"}
        vectors: List[List[float]] = []

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(settings.PROVIDER_REQUEST_TIMEOUT_SECONDS, connect=10.0)) as client:
                for idx in range(0, len(texts), DEFAULT_GEMINI_BATCH_SIZE):
                    batch = texts[idx: idx + DEFAULT_GEMINI_BATCH_SIZE]
                    requests_payload = [
                        {
                            "model": f"models/{self.model_id}",
                            "content": {"parts": [{"text": text[:16000]}]},
                            "taskType": mapped_task,
                        }
                        for text in batch
                    ]
                    resp = await client.post(url, headers=headers, json={"requests": requests_payload})
                    if resp.status_code >= 400:
                        classify_http_status_error(self.provider_name, self.model_id, resp.status_code, resp.text)
                    data = resp.json()
                    embeddings = data.get("embeddings") or []
                    if len(embeddings) != len(batch):
                        raise ProviderUnavailableException(self.provider_name)
                    for item in embeddings:
                        raw_vals = item.get("values") or []
                        if not raw_vals:
                            raise ProviderUnavailableException(self.provider_name)
                        vectors.append(_l2_normalize([float(x) for x in raw_vals]))
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutException(self.provider_name) from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailableException(self.provider_name) from exc

        dims = len(vectors[0]) if vectors else 0
        return EmbeddingResult(
            vectors=vectors,
            provider=self.provider_name,
            model=self.model_id,
            dimensions=dims,
            is_mock=False,
        )


class OpenAIEmbeddingProvider(BaseEmbeddingProvider):
    provider_name = "openai"

    async def embed_texts(
        self,
        texts: List[str],
        *,
        task_type: str = "RETRIEVAL_DOCUMENT",
        api_key: Optional[str] = None,
    ) -> EmbeddingResult:
        effective_key = api_key or settings.OPENAI_API_KEY
        if not effective_key:
            raise ProviderConfigurationException(self.provider_name)
        validate_embedding_model_support(self.provider_name, self.model_id)

        url = "https://api.openai.com/v1/embeddings"
        headers = {"Authorization": f"Bearer {effective_key}", "content-type": "application/json"}
        vectors: List[List[float]] = []

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(settings.PROVIDER_REQUEST_TIMEOUT_SECONDS, connect=10.0)) as client:
                for idx in range(0, len(texts), DEFAULT_OPENAI_BATCH_SIZE):
                    batch = [t[:24000] for t in texts[idx: idx + DEFAULT_OPENAI_BATCH_SIZE]]
                    resp = await client.post(url, headers=headers, json={"model": self.model_id, "input": batch})
                    if resp.status_code >= 400:
                        classify_http_status_error(self.provider_name, self.model_id, resp.status_code, resp.text)
                    data = resp.json()
                    rows = sorted(data.get("data") or [], key=lambda r: r.get("index", 0))
                    if len(rows) != len(batch):
                        raise ProviderUnavailableException(self.provider_name)
                    for row in rows:
                        raw_vals = row.get("embedding") or []
                        if not raw_vals:
                            raise ProviderUnavailableException(self.provider_name)
                        vectors.append(_l2_normalize([float(x) for x in raw_vals]))
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutException(self.provider_name) from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailableException(self.provider_name) from exc

        dims = len(vectors[0]) if vectors else 0
        return EmbeddingResult(
            vectors=vectors,
            provider=self.provider_name,
            model=self.model_id,
            dimensions=dims,
            is_mock=False,
        )


class MockEmbeddingProvider(BaseEmbeddingProvider):
    """Deterministic unit-test/offline embedding stub; only used when FRIDAY_AI_PROVIDER=mock and no real key is supplied."""

    provider_name = "mock"

    def __init__(self, model_id: str = "mock-embedding-v1", dimensions: int = 64):
        super().__init__(model_id)
        self.dimensions = dimensions

    async def embed_texts(
        self,
        texts: List[str],
        *,
        task_type: str = "RETRIEVAL_DOCUMENT",
        api_key: Optional[str] = None,
    ) -> EmbeddingResult:
        vectors: List[List[float]] = []
        for text in texts:
            vec = [0.0] * self.dimensions
            tokens = [tok for tok in text.casefold().split() if tok]
            if not tokens:
                vec[0] = 1.0
            else:
                for tok in tokens:
                    digest = hashlib.sha256(tok.encode("utf-8")).digest()
                    idx = int.from_bytes(digest[:4], "big") % self.dimensions
                    sign = 1.0 if (digest[4] % 2 == 0) else -1.0
                    vec[idx] += sign
            vectors.append(_l2_normalize(vec))
        return EmbeddingResult(
            vectors=vectors,
            provider=self.provider_name,
            model=self.model_id,
            dimensions=self.dimensions,
            is_mock=True,
        )


class EmbeddingRouter:
    """Resolve and execute compatible embedding requests without silently faking vectors."""

    def _provider_specs(self) -> Dict[str, Tuple[type, str, Optional[str]]]:
        return {
            "gemini": (GeminiEmbeddingProvider, settings.GEMINI_EMBEDDING_MODEL, settings.GEMINI_API_KEY),
            "openai": (OpenAIEmbeddingProvider, settings.OPENAI_EMBEDDING_MODEL, settings.OPENAI_API_KEY),
        }

    def available_models(self, api_keys: Optional[Dict[str, str]] = None) -> List[Dict]:
        mode = settings.EMBEDDING_PROVIDER
        if mode == "disabled":
            return []
        specs = self._provider_specs()
        keys = api_keys or {}
        ordered = [mode] if mode in specs else list(EMBEDDING_CAPABLE_PROVIDERS)
        out: List[Dict] = []
        for prov in ordered:
            _, default_model, env_key = specs[prov]
            has_key = bool(keys.get(prov) or env_key)
            for model_id in EMBEDDING_MODELS_BY_PROVIDER[prov]:
                out.append({
                    "id": model_id,
                    "provider": prov,
                    "is_default_for_provider": model_id == default_model,
                    "isAvailable": has_key,
                })
        return out

    def _candidate_chain(
        self,
        provider: Optional[str] = None,
        model: Optional[str] = None,
        api_keys: Optional[Dict[str, str]] = None,
    ) -> List[Tuple[BaseEmbeddingProvider, Optional[str]]]:
        keys = {k.lower(): v for k, v in (api_keys or {}).items() if v}
        specs = self._provider_specs()

        if settings.EMBEDDING_PROVIDER == "disabled":
            raise ProviderConfigurationException("embeddings")

        inferred = _infer_embedding_provider(model) if model else None
        requested_provider = (provider or inferred or "").strip().lower() or None

        if requested_provider:
            if requested_provider in CHAT_ONLY_PROVIDERS or requested_provider not in specs:
                raise ProviderEmbeddingUnsupportedException(
                    requested_provider,
                    f"Provider '{requested_provider}' does not support text embeddings.",
                )
            cls, default_model, env_key = specs[requested_provider]
            target_model = model or default_model
            validate_embedding_model_support(requested_provider, target_model)
            effective_key = keys.get(requested_provider) or env_key
            if not effective_key:
                raise ProviderConfigurationException(requested_provider)
            return [(cls(target_model), effective_key)]

        if settings.FRIDAY_AI_PROVIDER == "mock" and not keys:
            return [(MockEmbeddingProvider(), None)]

        order = (
            [settings.EMBEDDING_PROVIDER]
            if settings.EMBEDDING_PROVIDER in specs
            else list(EMBEDDING_CAPABLE_PROVIDERS)
        )
        chain: List[Tuple[BaseEmbeddingProvider, Optional[str]]] = []
        for prov in order:
            cls, default_model, env_key = specs[prov]
            effective_key = keys.get(prov) or env_key
            if effective_key:
                validate_embedding_model_support(prov, default_model)
                chain.append((cls(default_model), effective_key))
        if not chain:
            raise ProviderConfigurationException("embeddings")
        return chain

    async def embed(
        self,
        texts: List[str],
        *,
        provider: Optional[str] = None,
        model: Optional[str] = None,
        task_type: str = "RETRIEVAL_DOCUMENT",
        api_keys: Optional[Dict[str, str]] = None,
    ) -> EmbeddingResult:
        cleaned = [str(t or "").strip() or " " for t in texts]
        chain = self._candidate_chain(provider=provider, model=model, api_keys=api_keys)
        last_exc: Optional[Exception] = None
        for idx, (impl, key) in enumerate(chain):
            try:
                return await impl.embed_texts(cleaned, task_type=task_type, api_key=key)
            except ProviderAuthenticationException:
                # Never mask invalid credentials with failover
                raise
            except (ProviderUnavailableException, ProviderTimeoutException, ProviderRateLimitException) as exc:
                last_exc = exc
                if idx + 1 < len(chain):
                    continue
                raise
        if last_exc:
            raise last_exc
        raise ProviderConfigurationException("embeddings")


embedding_router = EmbeddingRouter()
