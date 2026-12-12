from typing import Dict, List, Optional, Tuple, Type

import httpx

from app.core.config import settings
from app.core.errors import FridayAIException, ProviderConfigurationException
from app.providers.base import BaseProvider
from app.providers.http_providers import AnthropicProvider, GeminiProvider, OpenAIProvider
from app.providers.mock_provider import MockProvider

PROVIDER_DISPLAY_NAMES = {
    "openai": "OpenAI",
    "anthropic": "Anthropic",
    "gemini": "Gemini",
}

# Retired / alias model IDs mapped to the provider's active configured default
LEGACY_MODEL_PROVIDER = {
    "gpt-4o": "openai",
    "claude-3-7-sonnet": "anthropic",
    "claude-3-5-sonnet": "anthropic",
    "gemini-2-flash": "gemini",
    "gemini-1.5-pro": "gemini",
    "gemini-2.5-flash": "gemini",
    "gemini-2.5-pro": "gemini",
}

RETIRED_MODEL_ALIASES = {
    "claude-3-7-sonnet": "anthropic",
    "claude-3-5-sonnet": "anthropic",
    "gemini-2-flash": "gemini",
    "gemini-1.5-pro": "gemini",
    "gemini-2.5-flash": "gemini",
    "gemini-2.5-pro": "gemini",
}

ADDITIONAL_SUPPORTED_MODELS = {
    "openai": ["gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini"],
    "anthropic": ["claude-opus-4-6", "claude-haiku-4-5-20251001"],
    "gemini": ["gemini-3.5-flash", "gemini-3.5-flash-lite"],
}


def infer_provider_from_model(model_id: str) -> Optional[str]:
    if model_id in LEGACY_MODEL_PROVIDER:
        return LEGACY_MODEL_PROVIDER[model_id]
    low = (model_id or "").lower()
    if "claude" in low or "anthropic" in low:
        return "anthropic"
    if "gpt" in low or "openai" in low or low.startswith(("o1", "o3", "o4")):
        return "openai"
    if "gemini" in low or "google" in low:
        return "gemini"
    return None


class ModelRouter:
    """Resolve only configured model IDs; never silently replace a real model with a mock."""

    def _provider_specs(self) -> Dict[str, Tuple[Type[BaseProvider], str, Optional[str]]]:
        return {
            "openai": (OpenAIProvider, settings.OPENAI_MODEL, settings.OPENAI_API_KEY),
            "anthropic": (AnthropicProvider, settings.ANTHROPIC_MODEL, settings.ANTHROPIC_API_KEY),
            "gemini": (GeminiProvider, settings.GEMINI_MODEL, settings.GEMINI_API_KEY),
        }

    def available_models(self) -> List[Dict]:
        mode = settings.FRIDAY_AI_PROVIDER
        if mode == "mock":
            return [
                {"id": "claude-3-7-sonnet", "label": "F.R.I.D.A.Y. Mock (Claude-style)", "provider": "anthropic", "is_mock": True},
                {"id": "gpt-4o", "label": "F.R.I.D.A.Y. Mock (GPT-style)", "provider": "openai", "is_mock": True},
                {"id": "gemini-2-flash", "label": "F.R.I.D.A.Y. Mock (Gemini-style)", "provider": "gemini", "is_mock": True},
            ]

        specs = self._provider_specs()
        providers = specs.items() if mode == "auto" else [(mode, specs[mode])]
        models: List[Dict] = []
        seen = set()

        for provider_name, (provider_cls, default_model, api_key) in providers:
            if not (api_key and default_model):
                continue
            caps = provider_cls(default_model).capabilities.model_dump()
            display_name = PROVIDER_DISPLAY_NAMES.get(provider_name, provider_name.title())
            candidate_ids = [default_model]
            for extra in ADDITIONAL_SUPPORTED_MODELS.get(provider_name, []):
                if extra not in candidate_ids:
                    candidate_ids.append(extra)
            for model_id in candidate_ids:
                if model_id in seen:
                    continue
                seen.add(model_id)
                models.append({
                    "id": model_id,
                    "label": f"{display_name} · {model_id}",
                    "provider": provider_name,
                    "is_default_for_provider": model_id == default_model,
                    "capabilities": caps,
                })
        return models

    def configured_providers(self) -> List[str]:
        if settings.FRIDAY_AI_PROVIDER == "mock":
            return []
        specs = self._provider_specs()
        if settings.FRIDAY_AI_PROVIDER == "auto":
            return [name for name, (_, model_id, key) in specs.items() if key and model_id]
        name = settings.FRIDAY_AI_PROVIDER
        _, model_id, key = specs.get(name, (None, None, None))
        return [name] if (key and model_id) else []

    def resolve_provider(self, requested_model: str = "gpt-4o", api_key: Optional[str] = None) -> BaseProvider:
        mode = settings.FRIDAY_AI_PROVIDER
        if mode == "mock" and not api_key:
            return MockProvider(requested_model or "mock-nebula-v2")

        expected_provider = infer_provider_from_model(requested_model)
        specs = self._provider_specs()

        if mode in ("mock", "auto"):
            candidates = specs.items()
        else:
            candidates = [(mode, specs.get(mode, (None, None, None)))]

        for provider_name, (provider_class, configured_model, env_api_key) in candidates:
            if not provider_class:
                continue
            if expected_provider and expected_provider != provider_name:
                continue
            if requested_model == configured_model or expected_provider == provider_name:
                effective_key = api_key or env_api_key
                if not effective_key:
                    raise ProviderConfigurationException(provider_name)
                target_model = (
                    configured_model
                    if requested_model in RETIRED_MODEL_ALIASES and RETIRED_MODEL_ALIASES[requested_model] == provider_name
                    else (requested_model or configured_model)
                )
                return provider_class(target_model)

        raise FridayAIException(
            message="The selected model is not configured for this F.R.I.D.A.Y. service.",
            status_code=400,
            error_code="MODEL_NOT_AVAILABLE",
        )

    async def verify_provider_credentials(self, provider_name: str, api_key: str) -> Dict:
        """Read-only upstream credential check without returning or logging secrets."""
        prov = (provider_name or "").strip().lower()
        key = (api_key or "").strip()
        if not key:
            return {"valid": False, "provider": prov, "errorCode": "PROVIDER_NOT_CONFIGURED", "message": "API key is empty."}

        endpoints = {
            "openai": (
                "https://api.openai.com/v1/models",
                {"Authorization": f"Bearer {key}"},
            ),
            "anthropic": (
                "https://api.anthropic.com/v1/models",
                {"x-api-key": key, "anthropic-version": "2023-06-01"},
            ),
            "gemini": (
                "https://generativelanguage.googleapis.com/v1beta/models?pageSize=20",
                {"x-goog-api-key": key},
            ),
        }
        if prov not in endpoints:
            return {"valid": False, "provider": prov, "errorCode": "UNSUPPORTED_PROVIDER", "message": f"Verification unsupported for '{prov}'."}

        url, headers = endpoints[prov]
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(12.0, connect=8.0)) as client:
                resp = await client.get(url, headers=headers)
            if resp.status_code == 200:
                return {"valid": True, "provider": prov, "message": f"{PROVIDER_DISPLAY_NAMES.get(prov, prov.title())} credentials verified."}
            if resp.status_code in (401, 403):
                return {"valid": False, "provider": prov, "errorCode": "PROVIDER_AUTH_FAILED", "message": f"Invalid or expired {PROVIDER_DISPLAY_NAMES.get(prov, prov.title())} API key."}
            if resp.status_code == 429:
                return {"valid": True, "provider": prov, "warning": "RATE_LIMITED", "message": f"{PROVIDER_DISPLAY_NAMES.get(prov, prov.title())} key accepted, currently rate-limited."}
            return {"valid": False, "provider": prov, "errorCode": "PROVIDER_UNAVAILABLE", "message": f"{PROVIDER_DISPLAY_NAMES.get(prov, prov.title())} verification returned HTTP {resp.status_code}."}
        except httpx.TimeoutException:
            return {"valid": False, "provider": prov, "errorCode": "PROVIDER_TIMEOUT", "message": f"{PROVIDER_DISPLAY_NAMES.get(prov, prov.title())} verification timed out."}
        except httpx.HTTPError:
            return {"valid": False, "provider": prov, "errorCode": "PROVIDER_UNAVAILABLE", "message": f"Unable to reach {PROVIDER_DISPLAY_NAMES.get(prov, prov.title())} API."}


router = ModelRouter()
