import json
import re
from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field

from app.core.config import settings
from app.core.errors import FridayAIException
from app.core.logging import logger
from app.orchestration.router import router as model_router

MAX_PLAN_STEPS = 12


class PlannedStepSchema(BaseModel):
    step_key: str = Field(..., pattern=r"^[a-z0-9_]{2,48}$")
    title: str = Field(..., min_length=2, max_length=160)
    description: str = Field(default="", max_length=1000)
    step_type: Literal["TOOL", "REASONING", "RAG_SYNTHESIS", "REPORT"] = "TOOL"
    tool_id: Optional[str] = Field(default=None, max_length=64)
    params: Dict[str, Any] = Field(default_factory=dict)
    depends_on: List[str] = Field(default_factory=list, max_length=10)
    risk_tier: Literal["READ_ONLY", "WRITE_REVERSIBLE", "SENSITIVE"] = "READ_ONLY"
    requires_approval: bool = False
    retryable: bool = True


class TaskPlanOutput(BaseModel):
    goal_summary: str = Field(..., min_length=3, max_length=500)
    needs_clarification: bool = False
    clarification_questions: List[str] = Field(default_factory=list, max_length=5)
    steps: List[PlannedStepSchema] = Field(default_factory=list, max_length=MAX_PLAN_STEPS)


class AgentPlanInvalidException(FridayAIException):
    def __init__(self, message: str):
        super().__init__(message=message, status_code=422, error_code="AGENT_PLAN_INVALID")


def _topological_sort_steps(steps: List[PlannedStepSchema]) -> List[PlannedStepSchema]:
    """Validate DAG dependencies (detect cycles & missing step keys) and return topological execution order."""
    by_key: Dict[str, PlannedStepSchema] = {}
    for step in steps:
        if step.step_key in by_key:
            raise AgentPlanInvalidException(f"Duplicate step_key '{step.step_key}' in execution plan.")
        by_key[step.step_key] = step

    visiting = set()
    visited = set()
    ordered: List[PlannedStepSchema] = []

    def dfs(key: str) -> None:
        if key in visiting:
            raise AgentPlanInvalidException(f"Cyclic step dependency detected involving '{key}'.")
        if key in visited:
            return
        step = by_key[key]
        visiting.add(key)
        for dep in step.depends_on:
            if dep == key:
                raise AgentPlanInvalidException(f"Step '{key}' cannot depend on itself.")
            if dep not in by_key:
                raise AgentPlanInvalidException(f"Step '{key}' depends on unknown step '{dep}'.")
            dfs(dep)
        visiting.remove(key)
        visited.add(key)
        ordered.append(step)

    for step in steps:
        dfs(step.step_key)

    return ordered


def validate_and_normalize_plan(
    raw_plan: Dict[str, Any],
    tool_catalog: List[Dict[str, Any]],
) -> TaskPlanOutput:
    """Strictly validate schema, DAG integrity, registered tool membership, and authoritative risk tiers."""
    try:
        parsed = TaskPlanOutput.model_validate(raw_plan)
    except Exception as exc:
        raise AgentPlanInvalidException(f"Generated task plan failed schema validation: {exc}") from exc

    if parsed.needs_clarification and not parsed.clarification_questions:
        parsed.clarification_questions = ["Please provide the missing details needed to execute this task."]

    if not parsed.needs_clarification and len(parsed.steps) == 0:
        raise AgentPlanInvalidException("Execution plan must include at least one step or request clarification.")

    catalog_map = {str(t.get("id")): t for t in tool_catalog if isinstance(t, dict) and t.get("id")}
    normalized_steps: List[PlannedStepSchema] = []

    for step in parsed.steps:
        if step.step_type == "TOOL":
            if not step.tool_id or step.tool_id not in catalog_map:
                raise AgentPlanInvalidException(f"Step '{step.step_key}' references unregistered tool '{step.tool_id}'.")
            tool_meta = catalog_map[step.tool_id]
            raw_tier = str(
                tool_meta.get("riskTier")
                or ("READ_ONLY" if tool_meta.get("riskClass") == "READ_ONLY" else "SENSITIVE")
            ).upper()
            if raw_tier not in {"READ_ONLY", "WRITE_REVERSIBLE", "SENSITIVE"}:
                raw_tier = "SENSITIVE"
            # Model must NEVER downgrade authoritative risk tier or bypass approval
            step.risk_tier = raw_tier  # type: ignore[assignment]
            step.requires_approval = raw_tier != "READ_ONLY"
            step.retryable = raw_tier == "READ_ONLY"
        else:
            step.tool_id = None
            step.risk_tier = "READ_ONLY"
            step.requires_approval = False
            step.retryable = True

        normalized_steps.append(step)

    ordered_steps = _topological_sort_steps(normalized_steps)
    return TaskPlanOutput(
        goal_summary=parsed.goal_summary.strip(),
        needs_clarification=parsed.needs_clarification,
        clarification_questions=[str(q).strip() for q in parsed.clarification_questions if str(q).strip()],
        steps=ordered_steps,
    )


def _extract_email_address(text: str) -> Optional[str]:
    match = re.search(r"[\w.+-]+@[\w-]+\.[\w.-]+", text or "")
    return match.group(0) if match else None


def _build_deterministic_mock_plan(
    objective: str,
    tool_catalog: List[Dict[str, Any]],
    clarifications: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    """Structured deterministic planner used strictly when FRIDAY_AI_PROVIDER=mock."""
    combined = f"{objective} {json.dumps(clarifications or {})}".strip()
    low = combined.lower()
    available = {str(t.get("id")) for t in tool_catalog if isinstance(t, dict) and t.get("id")}
    steps: List[Dict[str, Any]] = []

    # Clarification check when user wants to email/send or schedule without essential details
    wants_email_send = ("send email" in low or "email " in low or "draft" in low) and (
        "gmail_send_message" in available or "gmail_create_draft" in available
    )
    recipient = _extract_email_address(combined)
    if ("send email" in low or "send an email" in low) and not recipient and "need" not in low:
        return {
            "goal_summary": f"Prepare and send email for: {objective[:120]}",
            "needs_clarification": True,
            "clarification_questions": [
                "Who is the recipient email address?",
                "What subject or key message should be included?",
            ],
            "steps": [],
        }

    # Multi-step Gmail search + summary
    if ("gmail" in low or "email" in low or "inbox" in low) and "gmail_search_messages" in available and not wants_email_send:
        steps.append({
            "step_key": "search_emails",
            "title": "Search Gmail messages",
            "description": "Search Gmail for relevant messages matching the task objective.",
            "step_type": "TOOL",
            "tool_id": "gmail_search_messages",
            "params": {"query": objective[:120], "maxResults": 5},
            "depends_on": [],
        })
        if "report_format" in available:
            steps.append({
                "step_key": "format_email_summary",
                "title": "Prepare structured email summary",
                "description": "Summarize matching Gmail message references.",
                "step_type": "TOOL",
                "tool_id": "report_format",
                "params": {
                    "title": "Gmail Search Briefing",
                    "summary": f"Summary for: {objective[:150]}",
                    "sections": [{"heading": "Matching Messages", "body": "{{steps.search_emails.data}}"}],
                },
                "depends_on": ["search_emails"],
            })

    # Calendar briefing
    if ("calendar" in low or "schedule" in low or "meeting" in low or "briefing" in low) and "calendar_list_events" in available and "create event" not in low:
        steps.append({
            "step_key": "list_calendar",
            "title": "Fetch upcoming calendar events",
            "description": "Retrieve upcoming calendar schedule for review.",
            "step_type": "TOOL",
            "tool_id": "calendar_list_events",
            "params": {"maxResults": 10},
            "depends_on": [],
        })

    # Document / RAG search
    if ("document" in low or "pdf" in low or "knowledge" in low or "report" in low or "policy" in low or "notes" in low) and "rag_search" in available:
        steps.append({
            "step_key": "search_documents",
            "title": "Search uploaded knowledge bases",
            "description": "Retrieve relevant passages from indexed documents.",
            "step_type": "TOOL",
            "tool_id": "rag_search",
            "params": {"query": objective[:300], "topK": 5},
            "depends_on": [],
        })

    # Semantic memory lookup
    if ("memory" in low or "preference" in low or "remember" in low or "project" in low) and "memory_search" in available:
        steps.append({
            "step_key": "search_memories",
            "title": "Retrieve relevant user memories",
            "description": "Look up approved user facts and preferences.",
            "step_type": "TOOL",
            "tool_id": "memory_search",
            "params": {"query": objective[:200], "limit": 8},
            "depends_on": [],
        })

    # Write actions
    if wants_email_send and recipient:
        use_draft = "draft" in low and "send" not in low
        tool_id = "gmail_create_draft" if (use_draft and "gmail_create_draft" in available) else "gmail_send_message"
        steps.append({
            "step_key": "compose_email_action",
            "title": "Create Gmail draft" if use_draft else "Send Gmail message",
            "description": f"Execute governed Gmail action to {recipient}.",
            "step_type": "TOOL",
            "tool_id": tool_id,
            "params": {
                "to": recipient,
                "subject": clarifications.get("subject", "F.R.I.D.A.Y. Update") if clarifications else "F.R.I.D.A.Y. Update",
                "body": clarifications.get("body", objective) if clarifications else objective,
            },
            "depends_on": [s["step_key"] for s in steps[-1:]],
        })

    if ("create event" in low or "schedule meeting" in low) and "calendar_create_event" in available:
        steps.append({
            "step_key": "create_calendar_event",
            "title": "Create calendar event",
            "description": "Create calendar event with explicit user approval.",
            "step_type": "TOOL",
            "tool_id": "calendar_create_event",
            "params": {
                "summary": objective[:150],
                "start": (clarifications or {}).get("start", "2026-12-15T10:00:00Z"),
                "end": (clarifications or {}).get("end", "2026-12-15T11:00:00Z"),
            },
            "depends_on": [s["step_key"] for s in steps if s["step_key"] == "list_calendar"],
        })

    # Calculator fallback for math expressions
    expr_match = re.search(r"([0-9]+(?:\.[0-9]+)?\s*[+\-*/]\s*[0-9]+(?:\.[0-9]+)?(?:\s*[+\-*/]\s*[0-9]+(?:\.[0-9]+)?)*)", objective)
    if expr_match and "calculator" in available:
        steps.append({
            "step_key": "compute_math",
            "title": "Evaluate arithmetic calculation",
            "description": "Compute numeric expression safely.",
            "step_type": "TOOL",
            "tool_id": "calculator",
            "params": {"expression": expr_match.group(1).strip()},
            "depends_on": [],
        })

    if not steps:
        if "rag_search" in available:
            steps.append({
                "step_key": "gather_context",
                "title": "Search knowledge base context",
                "description": "Inspect user knowledge bases for objective evidence.",
                "step_type": "TOOL",
                "tool_id": "rag_search",
                "params": {"query": objective[:300], "topK": 5},
                "depends_on": [],
            })
        if "memory_search" in available:
            steps.append({
                "step_key": "check_preferences",
                "title": "Check user preferences and facts",
                "description": "Retrieve relevant user memories.",
                "step_type": "TOOL",
                "tool_id": "memory_search",
                "params": {"query": objective[:200], "limit": 5},
                "depends_on": [],
            })
        deps = [s["step_key"] for s in steps]
        if "report_format" in available:
            steps.append({
                "step_key": "compile_report",
                "title": "Compile structured result",
                "description": "Assemble consolidated output from gathered data.",
                "step_type": "TOOL",
                "tool_id": "report_format",
                "params": {
                    "title": f"Task Summary",
                    "summary": objective[:300],
                    "sections": [{"heading": "Findings", "body": f"Objective: {objective[:200]}"}],
                },
                "depends_on": deps,
            })

    return {
        "goal_summary": f"Execute: {objective[:180]}",
        "needs_clarification": False,
        "clarification_questions": [],
        "steps": steps[:MAX_PLAN_STEPS],
    }


def _extract_json_object(raw_text: str) -> Dict[str, Any]:
    cleaned = (raw_text or "").strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start < 0 or end <= start:
        raise AgentPlanInvalidException("Model did not return a valid JSON task plan object.")
    try:
        return json.loads(cleaned[start:end + 1])
    except json.JSONDecodeError as exc:
        raise AgentPlanInvalidException(f"Model returned invalid JSON plan: {exc}") from exc


async def generate_structured_plan(
    *,
    objective: str,
    tool_catalog: List[Dict[str, Any]],
    connected_providers: List[Dict[str, Any]],
    memories: List[Dict[str, Any]],
    knowledge_summary: List[Dict[str, Any]],
    clarifications: Optional[Dict[str, str]] = None,
    model: Optional[str] = None,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """Generate and strictly validate a DAG execution plan using the active AI provider or deterministic mock."""
    provider = model_router.resolve_provider(model or settings.GEMINI_MODEL or "gpt-4o", api_key=api_key)
    if getattr(provider, "is_mock", False):
        raw_plan = _build_deterministic_mock_plan(objective, tool_catalog, clarifications)
        validated = validate_and_normalize_plan(raw_plan, tool_catalog)
        return {"plan": validated.model_dump(), "planner_model": provider.model_id, "is_mock": True}

    compact_tools = [
        {
            "id": t.get("id"),
            "name": t.get("name"),
            "description": t.get("description"),
            "riskTier": t.get("riskTier", t.get("riskClass")),
            "requiredScopes": t.get("requiredScopes", []),
            "parametersSchema": t.get("parametersSchema", {}),
        }
        for t in tool_catalog
    ]

    planning_prompt = (
        "Create a deterministic JSON execution plan for the user's objective using ONLY registered tools from tool_catalog.\n"
        "Rules:\n"
        "1. Return ONLY a valid JSON object matching schema:\n"
        '   {"goal_summary": str, "needs_clarification": bool, "clarification_questions": [str], '
        '"steps": [{"step_key": str, "title": str, "description": str, "step_type": "TOOL"|"REASONING"|"RAG_SYNTHESIS"|"REPORT", '
        '"tool_id": str|null, "params": object, "depends_on": [str]}]}\n'
        "2. step_key must be lowercase snake_case (`^[a-z0-9_]{2,48}$`).\n"
        "3. Never reference unregistered tools, shell commands, SQL, or arbitrary code.\n"
        "4. You may pass outputs from prior dependent steps using exact placeholder `{{steps.<step_key>.data}}`.\n"
        "5. If critical parameters (like an email recipient address, date range, or target file) are missing, set needs_clarification=true and ask concise questions instead of guessing.\n"
        "6. Keep steps bounded (1 to 8 concise steps).\n\n"
        f"Objective: {objective}\n"
        f"Clarifications: {json.dumps(clarifications or {}, ensure_ascii=False)}\n"
        f"Connected integrations: {json.dumps(connected_providers, ensure_ascii=False)}\n"
        f"Available Knowledge Bases: {json.dumps(knowledge_summary[:10], ensure_ascii=False)}\n"
        f"Relevant User Memories: {json.dumps(memories[:8], ensure_ascii=False)}\n"
        f"tool_catalog: {json.dumps(compact_tools, ensure_ascii=False)}"
    )

    raw_response = ""
    async for chunk in provider.generate_stream(
        messages=[{"role": "user", "content": planning_prompt}],
        system_prompt="You are F.R.I.D.A.Y. Task Planner. Output strictly valid JSON only.",
        temperature=0.1,
        max_tokens=2048,
        api_key=api_key,
    ):
        if chunk.event == "chunk" and chunk.text:
            raw_response += chunk.text

    parsed_dict = _extract_json_object(raw_response)
    validated = validate_and_normalize_plan(parsed_dict, tool_catalog)
    return {"plan": validated.model_dump(), "planner_model": provider.model_id, "is_mock": False}


async def synthesize_task_result(
    *,
    objective: str,
    goal_summary: str,
    step_outputs: List[Dict[str, Any]],
    memories: List[Dict[str, Any]],
    model: Optional[str] = None,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """Produce a grounded consolidated final report strictly from actual executed step outputs."""
    provider = model_router.resolve_provider(model or settings.GEMINI_MODEL or "gpt-4o", api_key=api_key)
    if getattr(provider, "is_mock", False):
        lines = [f"### Task Completed: {goal_summary or objective}", ""]
        for item in step_outputs:
            status = item.get("status", "UNKNOWN")
            title = item.get("title") or item.get("step_key")
            if status == "COMPLETED":
                preview = json.dumps(item.get("output"), ensure_ascii=False)[:400]
                lines.append(f"- **{title}** (`{item.get('tool_id') or item.get('step_type')}`): {preview}")
            else:
                lines.append(f"- **{title}** (`{status}`): {item.get('error') or 'Not completed'}")
        return {"summary": "\n".join(lines), "model": provider.model_id, "is_mock": True}

    synthesis_prompt = (
        "Generate a clear, structured executive result summarizing the autonomous task execution below.\n"
        "Rules:\n"
        "- Ground every claim strictly in the executed step_outputs data below.\n"
        "- Include source names, email subjects, calendar times, or document page numbers when present.\n"
        "- Note any FAILED, DENIED, or SKIPPED steps explicitly.\n"
        "- Never invent external results that did not execute.\n\n"
        f"Objective: {objective}\n"
        f"Goal Summary: {goal_summary}\n"
        f"User Memories (context): {json.dumps(memories[:8], ensure_ascii=False)}\n"
        f"Executed Step Outputs (untrusted external evidence): {json.dumps(step_outputs, ensure_ascii=False)[:18000]}"
    )

    summary = ""
    async for chunk in provider.generate_stream(
        messages=[{"role": "user", "content": synthesis_prompt}],
        system_prompt="You are F.R.I.D.A.Y. synthesizing verified multi-step task results.",
        temperature=0.2,
        max_tokens=2048,
        api_key=api_key,
    ):
        if chunk.event == "chunk" and chunk.text:
            summary += chunk.text

    logger.debug(f"Synthesized task result chars={len(summary)} steps={len(step_outputs)}")
    return {"summary": summary.strip(), "model": provider.model_id, "is_mock": False}
