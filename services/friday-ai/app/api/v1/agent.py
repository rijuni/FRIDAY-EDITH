from typing import Any, Dict, List, Optional
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from app.agent.planner import generate_structured_plan, synthesize_task_result
from app.core.auth import verify_internal_caller

router = APIRouter()


class PlanTaskRequest(BaseModel):
    objective: str = Field(..., min_length=2, max_length=4000)
    tool_catalog: List[Dict[str, Any]] = Field(..., min_length=1, max_length=64)
    connected_providers: List[Dict[str, Any]] = Field(default_factory=list, max_length=20)
    memories: List[Dict[str, Any]] = Field(default_factory=list, max_length=30)
    knowledge_summary: List[Dict[str, Any]] = Field(default_factory=list, max_length=30)
    clarifications: Optional[Dict[str, str]] = None
    model: Optional[str] = Field(None, max_length=100)


class SynthesizeTaskRequest(BaseModel):
    objective: str = Field(..., min_length=1, max_length=4000)
    goal_summary: str = Field(default="", max_length=1000)
    step_outputs: List[Dict[str, Any]] = Field(default_factory=list, max_length=32)
    memories: List[Dict[str, Any]] = Field(default_factory=list, max_length=30)
    model: Optional[str] = Field(None, max_length=100)


@router.post("/plan")
async def plan_agent_task(
    request: Request,
    req: PlanTaskRequest,
    user_id: str = Depends(verify_internal_caller),
):
    forwarded_key = request.headers.get("x-provider-api-key")
    result = await generate_structured_plan(
        objective=req.objective,
        tool_catalog=req.tool_catalog,
        connected_providers=req.connected_providers,
        memories=req.memories,
        knowledge_summary=req.knowledge_summary,
        clarifications=req.clarifications,
        model=req.model,
        api_key=forwarded_key,
    )
    return {"status": "success", "ownerUserId": user_id, "data": result}


@router.post("/synthesize")
async def synthesize_agent_task(
    request: Request,
    req: SynthesizeTaskRequest,
    user_id: str = Depends(verify_internal_caller),
):
    forwarded_key = request.headers.get("x-provider-api-key")
    result = await synthesize_task_result(
        objective=req.objective,
        goal_summary=req.goal_summary,
        step_outputs=req.step_outputs,
        memories=req.memories,
        model=req.model,
        api_key=forwarded_key,
    )
    return {"status": "success", "ownerUserId": user_id, "data": result}
