import json
import re
from typing import Any, Dict, List, Optional

from app.core.config import settings
from app.core.logging import logger
from app.orchestration.router import router as model_router

MEMORY_TYPE_CATEGORIES = {
    "USER_FACT": "personal_fact",
    "USER_PREFERENCE": "user_preference",
    "ONGOING_PROJECT": "project_context",
    "INFERRED_INFO": "personal_fact",
    "TEMP_CONTEXT": "project_context",
}

_EPHEMERAL_PATTERNS = [
    re.compile(r"^(hi|hello|hey|thanks|thank you|ok|okay|cool|sure|got it|bye)[!.? ]*$", re.IGNORECASE),
    re.compile(r"\b(just for now|temporarily|for this one test|today only|right now only|one-off)\b", re.IGNORECASE),
]

_EXTRACTION_RULES = [
    # Preferences
    (
        re.compile(r"\b(?:i\s+prefer|please\s+always|always\s+respond|keep\s+(?:your\s+)?(?:answers|responses)|my\s+preferred\s+[\w\s]+is)\s+[^.!?\n]{4,180}", re.IGNORECASE),
        "USER_PREFERENCE",
        "user_preference",
        0.95,
        0.85,
    ),
    # Ongoing projects
    (
        re.compile(r"\b(?:i(?:'m|\s+am)\s+(?:building|working\s+on|developing)|we(?:'re|\s+are)\s+(?:building|working\s+on|migrating)|my\s+(?:current\s+)?project\s+(?:is|uses))\s+[^.!?\n]{4,200}", re.IGNORECASE),
        "ONGOING_PROJECT",
        "project_context",
        0.92,
        0.82,
    ),
    # Explicit user facts
    (
        re.compile(r"\b(?:my\s+name\s+is|i\s+work\s+(?:at|as)|i\s+live\s+in|i\s+am\s+a\s+[\w\s-]{2,40}|our\s+(?:stack|database|backend|frontend)\s+uses)\s+[^.!?\n]{3,180}", re.IGNORECASE),
        "USER_FACT",
        "personal_fact",
        0.94,
        0.85,
    ),
    # Coding style preferences
    (
        re.compile(r"\b(?:use\s+tabs|use\s+spaces|follow\s+[\w\s-]+\s+style|i\s+(?:write|code\s+in)\s+[\w+#.-]{2,40})\b[^.!?\n]{0,140}", re.IGNORECASE),
        "USER_PREFERENCE",
        "coding_style",
        0.91,
        0.78,
    ),
]

_INFERRED_PATTERNS = [
    re.compile(r"\b(?:we\s+usually|i\s+usually|usually\s+i|typically\s+i|often\s+i|generally\s+i|most\s+of\s+our\s+[\w\s]+is)\s+[^.!?\n]{5,180}", re.IGNORECASE),
]


def is_ephemeral_or_irrelevant(text: str) -> bool:
    cleaned = " ".join((text or "").strip().split())
    if len(cleaned) < 12:
        return True
    return any(pat.search(cleaned) for pat in _EPHEMERAL_PATTERNS)


def extract_rule_based_candidates(user_message: str) -> List[Dict[str, Any]]:
    text = (user_message or "").strip()
    if is_ephemeral_or_irrelevant(text):
        return []

    candidates: List[Dict[str, Any]] = []
    seen = set()

    for pattern, mem_type, category, confidence, importance in _EXTRACTION_RULES:
        for match in pattern.finditer(text):
            snippet = " ".join(match.group(0).strip().rstrip(".,;").split())
            if len(snippet) < 8 or is_ephemeral_or_irrelevant(snippet):
                continue
            key = snippet.casefold()
            if key in seen:
                continue
            seen.add(key)
            candidates.append({
                "memory_type": mem_type,
                "category": category,
                "content": snippet,
                "confidence": confidence,
                "importance": importance,
                "requires_approval": False,
            })

    for pattern in _INFERRED_PATTERNS:
        for match in pattern.finditer(text):
            snippet = " ".join(match.group(0).strip().rstrip(".,;").split())
            if len(snippet) < 10 or snippet.casefold() in seen or is_ephemeral_or_irrelevant(snippet):
                continue
            seen.add(snippet.casefold())
            candidates.append({
                "memory_type": "INFERRED_INFO",
                "category": "personal_fact",
                "content": snippet,
                "confidence": 0.68,
                "importance": 0.60,
                "requires_approval": True,
            })

    return candidates[:8]


async def extract_memory_candidates(
    user_message: str,
    *,
    model: Optional[str] = None,
    api_key: Optional[str] = None,
    use_llm: bool = False,
) -> List[Dict[str, Any]]:
    """
    Extract durable semantic memory candidates while filtering out temporary conversation
    details and keeping uncertain inferences flagged with requires_approval=True.
    """
    candidates = extract_rule_based_candidates(user_message)
    if candidates or not use_llm or settings.FRIDAY_AI_PROVIDER == "mock" or is_ephemeral_or_irrelevant(user_message):
        return candidates

    try:
        provider = model_router.resolve_provider(model or settings.GEMINI_MODEL or "gpt-4o", api_key=api_key)
        if getattr(provider, "is_mock", False):
            return candidates
        prompt = (
            "Extract ONLY durable long-term memory facts, user preferences, or ongoing projects from the user message. "
            "Do NOT extract greetings, temporary one-off debugging details, or questions. "
            "Return JSON array of objects with fields: memory_type (USER_FACT|USER_PREFERENCE|ONGOING_PROJECT|INFERRED_INFO|TEMP_CONTEXT), "
            "category (personal_fact|user_preference|project_context|coding_style), content, confidence (0..1), importance (0..1). "
            "If nothing durable is present, return [].\n\nUser message:\n"
            + user_message[:2500]
        )
        raw = ""
        async for chunk in provider.generate_stream(
            messages=[{"role": "user", "content": prompt}],
            system_prompt="You are a strict JSON memory extraction classifier.",
            temperature=0.1,
            max_tokens=512,
            api_key=api_key,
        ):
            if chunk.event == "chunk" and chunk.text:
                raw += chunk.text
        start_idx = raw.find("[")
        end_idx = raw.rfind("]")
        if start_idx >= 0 and end_idx > start_idx:
            parsed = json.loads(raw[start_idx:end_idx + 1])
            if isinstance(parsed, list):
                out: List[Dict[str, Any]] = []
                for item in parsed[:6]:
                    if not isinstance(item, dict):
                        continue
                    mtype = str(item.get("memory_type") or "INFERRED_INFO").upper()
                    if mtype == "TEMP_CONTEXT":
                        continue
                    if mtype not in MEMORY_TYPE_CATEGORIES:
                        mtype = "INFERRED_INFO"
                    content = " ".join(str(item.get("content") or "").strip().split())
                    if len(content) < 8 or is_ephemeral_or_irrelevant(content):
                        continue
                    conf = max(0.1, min(1.0, float(item.get("confidence") or 0.7)))
                    imp = max(0.1, min(1.0, float(item.get("importance") or 0.65)))
                    cat = str(item.get("category") or MEMORY_TYPE_CATEGORIES[mtype])
                    out.append({
                        "memory_type": mtype,
                        "category": cat,
                        "content": content[:1000],
                        "confidence": conf,
                        "importance": imp,
                        "requires_approval": mtype == "INFERRED_INFO" or conf < 0.88,
                    })
                return out
    except Exception as exc:
        logger.debug(f"LLM memory extraction skipped/fallback: {type(exc).__name__}")
    return candidates
