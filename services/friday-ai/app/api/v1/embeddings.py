from typing import Dict, List, Optional
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from app.core.auth import verify_internal_caller
from app.providers.embeddings import embedding_router

router = APIRouter()


class EmbedTextsRequest(BaseModel):
    texts: List[str] = Field(..., min_length=1, max_length=128)
    provider: Optional[str] = Field(None, max_length=40)
    model: Optional[str] = Field(None, max_length=100)
    task_type: str = Field(default="RETRIEVAL_DOCUMENT", max_length=40)


def _extract_provider_keys(request: Request) -> Dict[str, str]:
    keys: Dict[str, str] = {}
    gemini_hdr = request.headers.get("x-gemini-api-key")
    openai_hdr = request.headers.get("x-openai-api-key")
    generic_hdr = request.headers.get("x-provider-api-key")
    if gemini_hdr:
        keys["gemini"] = gemini_hdr.strip()
    if openai_hdr:
        keys["openai"] = openai_hdr.strip()
    if generic_hdr and not keys:
        provider_hint = (request.headers.get("x-provider-name") or "").strip().lower()
        if provider_hint:
            keys[provider_hint] = generic_hdr.strip()
    return keys


@router.get("/models")
async def list_embedding_models(request: Request, user_id: str = Depends(verify_internal_caller)):
    keys = _extract_provider_keys(request)
    return {
        "status": "success",
        "data": {
            "models": embedding_router.available_models(api_keys=keys),
        },
    }


@router.post("")
async def create_embeddings(
    request: Request,
    req: EmbedTextsRequest,
    user_id: str = Depends(verify_internal_caller),
):
    keys = _extract_provider_keys(request)
    result = await embedding_router.embed(
        req.texts,
        provider=req.provider,
        model=req.model,
        task_type=req.task_type,
        api_keys=keys,
    )
    return {
        "status": "success",
        "ownerUserId": user_id,
        "data": {
            "provider": result.provider,
            "model": result.model,
            "dimensions": result.dimensions,
            "is_mock": result.is_mock,
            "embeddings": result.vectors,
        },
    }
