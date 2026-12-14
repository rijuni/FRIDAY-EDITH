from typing import Optional
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from app.core.auth import verify_internal_caller
from app.memory.extractor import extract_memory_candidates

router = APIRouter()


class ExtractMemoryRequest(BaseModel):
    user_message: str = Field(..., min_length=1, max_length=16000)
    model: Optional[str] = Field(None, max_length=100)
    use_llm: bool = False


@router.post("/extract")
async def extract_memories(
    request: Request,
    req: ExtractMemoryRequest,
    user_id: str = Depends(verify_internal_caller),
):
    api_key = request.headers.get("x-provider-api-key")
    candidates = await extract_memory_candidates(
        req.user_message,
        model=req.model,
        api_key=api_key,
        use_llm=req.use_llm,
    )
    return {
        "status": "success",
        "ownerUserId": user_id,
        "data": {
            "candidates": candidates,
        },
    }
