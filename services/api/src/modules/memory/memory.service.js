import { prisma } from '../../repositories/prisma.js';
import { config } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import {
  cosineSimilarity,
  generateEmbeddings,
  normalizeMemoryText,
  resolveUserEmbeddingHeaders,
  sha256Text
} from '../knowledge/knowledge.service.js';

function getFridayAiUrl() {
  return process.env.FRIDAY_AI_SERVICE_URL || config.FRIDAY_AI_SERVICE_URL || 'http://127.0.0.1:8001';
}

export const CATEGORY_TO_MEMORY_TYPE = {
  user_preference: 'USER_PREFERENCE',
  coding_style: 'USER_PREFERENCE',
  project_context: 'ONGOING_PROJECT',
  personal_fact: 'USER_FACT'
};

export const MEMORY_TYPE_TO_CATEGORY = {
  USER_FACT: 'personal_fact',
  USER_PREFERENCE: 'user_preference',
  ONGOING_PROJECT: 'project_context',
  INFERRED_INFO: 'personal_fact',
  TEMP_CONTEXT: 'project_context'
};

const VALID_MEMORY_TYPES = new Set([
  'USER_FACT',
  'USER_PREFERENCE',
  'ONGOING_PROJECT',
  'TEMP_CONTEXT',
  'INFERRED_INFO'
]);

export function resolveMemoryClassification({ category, memoryType }) {
  const cleanType = memoryType && VALID_MEMORY_TYPES.has(String(memoryType).toUpperCase())
    ? String(memoryType).toUpperCase()
    : (CATEGORY_TO_MEMORY_TYPE[category] || 'USER_FACT');
  const cleanCategory = category || MEMORY_TYPE_TO_CATEGORY[cleanType] || 'personal_fact';
  return { category: cleanCategory, memoryType: cleanType };
}

function parseVector(rawJson) {
  if (!rawJson) return null;
  try {
    const arr = JSON.parse(rawJson);
    return Array.isArray(arr) && arr.length > 0 ? arr : null;
  } catch {
    return null;
  }
}

export function serializeMemoryRecord(row, similarityScore = null) {
  return {
    id: row.id,
    userId: row.userId,
    category: row.category,
    memoryType: row.memoryType,
    status: row.status,
    content: row.content,
    confidence: row.confidence,
    importance: row.importance,
    contentHash: row.contentHash,
    conflictWithId: row.conflictWithId,
    sourceConversationId: row.sourceConversationId,
    embeddingModel: row.embeddingModel,
    embeddingDims: row.embeddingDims,
    lastAccessedAt: row.lastAccessedAt,
    accessCount: row.accessCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(similarityScore !== null ? { relevanceScore: Number(similarityScore.toFixed(4)) } : {})
  };
}

/**
 * Check semantic similarity & topic overlap against user's existing non-rejected memories
 * so duplicates are collapsed and contradictory facts are queued for user approval.
 */
async function detectDuplicateOrConflict({ userId, memoryType, content, contentHash, vector, excludeId = null }) {
  const existing = await prisma.memoryItem.findMany({
    where: {
      userId,
      status: { in: ['APPROVED', 'PENDING_APPROVAL'] },
      ...(excludeId ? { NOT: { id: excludeId } } : {})
    },
    orderBy: { updatedAt: 'desc' },
    take: 200
  });

  const exactHash = existing.find((m) => m.contentHash && m.contentHash === contentHash);
  if (exactHash) {
    return { kind: 'duplicate', match: exactHash };
  }

  const normalizedIncoming = normalizeMemoryText(content).toLowerCase();
  const incomingTerms = new Set(normalizedIncoming.match(/[\p{L}\p{N}_'-]{3,}/gu) || []);

  for (const item of existing) {
    const itemNorm = normalizeMemoryText(item.content).toLowerCase();
    if (itemNorm === normalizedIncoming) {
      return { kind: 'duplicate', match: item };
    }

    const itemVec = parseVector(item.embeddingJson);
    if (vector && itemVec && vector.length === itemVec.length) {
      const sim = cosineSimilarity(vector, itemVec);
      if (sim >= 0.92) {
        return { kind: 'duplicate', match: item };
      }
      if (sim >= 0.78 && item.memoryType === memoryType && item.status === 'APPROVED') {
        return { kind: 'conflict', match: item };
      }
    }

    if (item.memoryType === memoryType && item.status === 'APPROVED' && incomingTerms.size >= 3) {
      const itemTerms = new Set(itemNorm.match(/[\p{L}\p{N}_'-]{3,}/gu) || []);
      let shared = 0;
      for (const term of incomingTerms) {
        if (itemTerms.has(term)) shared += 1;
      }
      const jaccard = shared / Math.max(1, new Set([...incomingTerms, ...itemTerms]).size);
      if (jaccard >= 0.85) {
        return { kind: 'duplicate', match: item };
      }
      if (jaccard >= 0.52 && shared >= 3) {
        return { kind: 'conflict', match: item };
      }
    }
  }

  return { kind: 'none', match: null };
}

export async function createMemoryWithSemantics({
  userId,
  category,
  memoryType,
  content,
  confidence = 1.0,
  importance = 0.75,
  status = 'APPROVED',
  sourceConversationId = null,
  requestId = ''
}) {
  const classified = resolveMemoryClassification({ category, memoryType });
  if (classified.memoryType === 'TEMP_CONTEXT') {
    return { ignored: true, reason: 'Temporary conversation context is not persisted as long-term memory.' };
  }

  const cleanedContent = normalizeMemoryText(content);
  const contentHash = sha256Text(cleanedContent.toLowerCase());

  const embedRes = await generateEmbeddings({
    userId,
    requestId,
    texts: [cleanedContent],
    taskType: 'RETRIEVAL_DOCUMENT'
  });
  const vector = embedRes.ok && Array.isArray(embedRes.embeddings[0]) ? embedRes.embeddings[0] : null;

  const dedup = await detectDuplicateOrConflict({
    userId,
    memoryType: classified.memoryType,
    content: cleanedContent,
    contentHash,
    vector
  });

  if (dedup.kind === 'duplicate' && dedup.match) {
    const refreshed = await prisma.memoryItem.update({
      where: { id: dedup.match.id },
      data: {
        importance: Math.max(dedup.match.importance, importance),
        confidence: Math.max(dedup.match.confidence, confidence),
        ...(vector && !dedup.match.embeddingJson
          ? {
              embeddingJson: JSON.stringify(vector),
              embeddingModel: embedRes.model,
              embeddingDims: embedRes.dimensions || vector.length
            }
          : {})
      }
    });
    return { deduplicated: true, conflict: false, memory: serializeMemoryRecord(refreshed) };
  }

  // Never silently turn uncertain inferences or conflicting facts into confirmed user facts
  const effectiveStatus =
    classified.memoryType === 'INFERRED_INFO' || confidence < 0.85 || dedup.kind === 'conflict'
      ? 'PENDING_APPROVAL'
      : status;

  const created = await prisma.memoryItem.create({
    data: {
      userId,
      category: classified.category,
      memoryType: classified.memoryType,
      status: effectiveStatus,
      content: cleanedContent,
      confidence,
      importance,
      contentHash,
      conflictWithId: dedup.kind === 'conflict' ? dedup.match?.id || null : null,
      sourceConversationId,
      embeddingJson: vector ? JSON.stringify(vector) : null,
      embeddingModel: embedRes.ok ? embedRes.model : null,
      embeddingDims: vector ? (embedRes.dimensions || vector.length) : 0
    }
  });

  return {
    deduplicated: false,
    conflict: dedup.kind === 'conflict',
    memory: serializeMemoryRecord(created)
  };
}

export async function updateMemoryWithSemantics({
  userId,
  id,
  category,
  memoryType,
  content,
  importance,
  status,
  requestId = ''
}) {
  const existing = await prisma.memoryItem.findFirst({ where: { id, userId } });
  if (!existing) return null;

  const nextClassified = resolveMemoryClassification({
    category: category ?? existing.category,
    memoryType: memoryType ?? (category ? CATEGORY_TO_MEMORY_TYPE[category] : existing.memoryType)
  });

  let nextContent = existing.content;
  let nextHash = existing.contentHash;
  let vectorFields = {};
  if (typeof content === 'string' && content.trim()) {
    nextContent = normalizeMemoryText(content);
    nextHash = sha256Text(nextContent.toLowerCase());
    const embedRes = await generateEmbeddings({
      userId,
      requestId,
      texts: [nextContent],
      taskType: 'RETRIEVAL_DOCUMENT'
    });
    const vector = embedRes.ok && Array.isArray(embedRes.embeddings[0]) ? embedRes.embeddings[0] : null;
    vectorFields = vector
      ? {
          embeddingJson: JSON.stringify(vector),
          embeddingModel: embedRes.model,
          embeddingDims: embedRes.dimensions || vector.length
        }
      : {};
  }

  const updated = await prisma.memoryItem.update({
    where: { id: existing.id },
    data: {
      category: nextClassified.category,
      memoryType: nextClassified.memoryType,
      content: nextContent,
      contentHash: nextHash,
      ...(typeof importance === 'number' ? { importance } : {}),
      ...(status ? { status } : {}),
      ...vectorFields
    }
  });

  return serializeMemoryRecord(updated);
}

export async function approveOrRejectMemory({ userId, id, action, category, memoryType, content, requestId = '' }) {
  const existing = await prisma.memoryItem.findFirst({ where: { id, userId } });
  if (!existing) return null;

  if (action === 'reject') {
    await prisma.memoryItem.update({
      where: { id: existing.id },
      data: { status: 'REJECTED' }
    });
    return { rejected: true, id: existing.id };
  }

  const nextContent = typeof content === 'string' && content.trim() ? normalizeMemoryText(content) : existing.content;
  const nextClassified = resolveMemoryClassification({
    category: category ?? existing.category,
    memoryType: memoryType ?? (existing.memoryType === 'INFERRED_INFO' ? 'USER_FACT' : existing.memoryType)
  });
  const nextHash = sha256Text(nextContent.toLowerCase());

  let vectorFields = {};
  if (!existing.embeddingJson || nextContent !== existing.content) {
    const embedRes = await generateEmbeddings({
      userId,
      requestId,
      texts: [nextContent],
      taskType: 'RETRIEVAL_DOCUMENT'
    });
    const vector = embedRes.ok && Array.isArray(embedRes.embeddings[0]) ? embedRes.embeddings[0] : null;
    if (vector) {
      vectorFields = {
        embeddingJson: JSON.stringify(vector),
        embeddingModel: embedRes.model,
        embeddingDims: embedRes.dimensions || vector.length
      };
    }
  }

  const approved = await prisma.$transaction(async (tx) => {
    if (existing.conflictWithId) {
      await tx.memoryItem.updateMany({
        where: { id: existing.conflictWithId, userId },
        data: { status: 'REJECTED' }
      });
    }
    return tx.memoryItem.update({
      where: { id: existing.id },
      data: {
        category: nextClassified.category,
        memoryType: nextClassified.memoryType,
        content: nextContent,
        contentHash: nextHash,
        confidence: 1.0,
        status: 'APPROVED',
        conflictWithId: null,
        ...vectorFields
      }
    });
  });

  return serializeMemoryRecord(approved);
}

export async function listAndSearchMemories({
  userId,
  query = '',
  status = null,
  memoryType = null,
  limit = 100,
  requestId = ''
}) {
  const rows = await prisma.memoryItem.findMany({
    where: {
      userId,
      status: status || { in: ['APPROVED', 'PENDING_APPROVAL'] },
      ...(memoryType ? { memoryType } : {})
    },
    orderBy: [{ updatedAt: 'desc' }],
    take: Math.min(200, Math.max(1, limit))
  });

  const cleanQuery = String(query || '').trim();
  if (!cleanQuery || rows.length === 0) {
    return rows.map((row) => serializeMemoryRecord(row));
  }

  let queryVec = null;
  let queryModel = null;
  if (rows.some((r) => Boolean(r.embeddingJson))) {
    const emb = await generateEmbeddings({
      userId,
      requestId,
      texts: [cleanQuery],
      taskType: 'RETRIEVAL_QUERY'
    });
    if (emb.ok && Array.isArray(emb.embeddings[0])) {
      queryVec = emb.embeddings[0];
      queryModel = emb.model;
    }
  }

  const terms = [...new Set(cleanQuery.toLowerCase().match(/[\p{L}\p{N}_'-]{2,}/gu) || [])];
  const scored = rows.map((row) => {
    const vec = parseVector(row.embeddingJson);
    const compatible = !queryModel || !row.embeddingModel || row.embeddingModel === queryModel;
    const semScore = queryVec && vec && compatible ? Math.max(0, cosineSimilarity(queryVec, vec)) : 0;
    const lower = row.content.toLowerCase();
    const lexHits = terms.reduce((acc, term) => acc + (lower.includes(term) ? 1 : 0), 0);
    const lexScore = terms.length ? lexHits / terms.length : 0;
    const score = queryVec ? (0.65 * semScore + 0.35 * lexScore) : lexScore;
    return { row, score };
  });

  return scored
    .filter((entry) => entry.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .map((entry) => serializeMemoryRecord(entry.row, entry.score));
}

/**
 * Retrieve contextually relevant APPROVED memories for active chat inference.
 * Never injects PENDING_APPROVAL, REJECTED, or TEMP_CONTEXT records.
 */
export async function retrieveRelevantMemories({
  userId,
  query,
  existingQueryEmbedding = null,
  limit = 10,
  requestId = ''
}) {
  const rows = await prisma.memoryItem.findMany({
    where: {
      userId,
      status: 'APPROVED',
      NOT: { memoryType: 'TEMP_CONTEXT' }
    },
    orderBy: [{ importance: 'desc' }, { updatedAt: 'desc' }],
    take: 150
  });

  if (rows.length === 0) return [];

  let queryVec = existingQueryEmbedding;
  let queryModel = null;
  if (!queryVec && query && rows.some((r) => Boolean(r.embeddingJson))) {
    const emb = await generateEmbeddings({
      userId,
      requestId,
      texts: [query],
      taskType: 'RETRIEVAL_QUERY'
    });
    if (emb.ok && Array.isArray(emb.embeddings[0])) {
      queryVec = emb.embeddings[0];
      queryModel = emb.model;
    }
  }

  const nowMs = Date.now();
  const terms = [...new Set(String(query || '').toLowerCase().match(/[\p{L}\p{N}_'-]{2,}/gu) || [])];

  const ranked = rows.map((row) => {
    const vec = parseVector(row.embeddingJson);
    const compatible = !queryModel || !row.embeddingModel || row.embeddingModel === queryModel;
    const semScore = queryVec && vec && compatible ? Math.max(0, cosineSimilarity(queryVec, vec)) : 0;
    const lower = row.content.toLowerCase();
    const lexHits = terms.reduce((acc, term) => acc + (lower.includes(term) ? 1 : 0), 0);
    const lexScore = terms.length ? lexHits / terms.length : 0;
    const ageDays = Math.max(0, (nowMs - new Date(row.lastAccessedAt || row.updatedAt).getTime()) / (1000 * 60 * 60 * 24));
    const recencyScore = Math.exp(-ageDays / 30);
    const importanceScore = Math.max(0, Math.min(1, row.importance * row.confidence));

    const combined = queryVec
      ? 0.55 * semScore + 0.20 * lexScore + 0.15 * importanceScore + 0.10 * recencyScore
      : 0.45 * lexScore + 0.35 * importanceScore + 0.20 * recencyScore;

    return { row, combined };
  });

  ranked.sort((a, b) => b.combined - a.combined);
  const selected = ranked.slice(0, limit).map((item) => item.row);

  if (selected.length > 0) {
    await prisma.memoryItem.updateMany({
      where: { id: { in: selected.map((m) => m.id) } },
      data: {
        lastAccessedAt: new Date(),
        accessCount: { increment: 1 }
      }
    }).catch(() => {});
  }

  return selected.map((m) => ({
    id: m.id,
    category: m.category,
    memoryType: m.memoryType,
    content: m.content,
    confidence: m.confidence,
    importance: m.importance
  }));
}

export async function extractMemoriesFromTurn({
  userId,
  conversationId,
  userMessage,
  model = null,
  useLlm = false,
  requestId = ''
}) {
  if (!userMessage || String(userMessage).trim().length < 12) return [];
  try {
    const keyHeaders = await resolveUserEmbeddingHeaders(userId);
    const resp = await fetch(`${getFridayAiUrl()}/v1/memory/extract`, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
        'X-User-Id': userId,
        'X-Request-Id': requestId || '',
        ...keyHeaders
      },
      body: JSON.stringify({
        user_message: userMessage,
        ...(model ? { model } : {}),
        use_llm: useLlm
      })
    });
    const contentType = resp.headers.get('content-type') || '';
    if (!resp.ok || !contentType.includes('application/json')) return [];
    const payload = await resp.json().catch(() => null);
    const candidates = payload?.data?.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) return [];

    const saved = [];
    for (const cand of candidates) {
      const outcome = await createMemoryWithSemantics({
        userId,
        category: cand.category,
        memoryType: cand.memory_type,
        content: cand.content,
        confidence: cand.confidence ?? 0.9,
        importance: cand.importance ?? 0.75,
        status: cand.requires_approval ? 'PENDING_APPROVAL' : 'APPROVED',
        sourceConversationId: conversationId,
        requestId
      });
      if (outcome?.memory) saved.push(outcome.memory);
    }
    return saved;
  } catch (err) {
    logger.debug({ err: err?.message, requestId }, 'Post-turn memory extraction skipped');
    return [];
  }
}
