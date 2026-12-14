import crypto from 'crypto';
import { prisma } from '../../repositories/prisma.js';
import { config } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import { providerKeyService } from '../secrets/providerKey.service.js';

function getFridayAiUrl() {
  return process.env.FRIDAY_AI_SERVICE_URL || config.FRIDAY_AI_SERVICE_URL || 'http://127.0.0.1:8001';
}

export function sha256Text(input) {
  return crypto.createHash('sha256').update(String(input || ''), 'utf8').digest('hex');
}

export function normalizeMemoryText(text) {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

export async function resolveUserEmbeddingHeaders(userId) {
  const headers = {};
  if (!userId) return headers;
  for (const [prov, headerName] of [
    ['gemini', 'X-Gemini-Api-Key'],
    ['openai', 'X-OpenAI-Api-Key']
  ]) {
    try {
      const resolved = await providerKeyService.resolveActiveKey({ userId, provider: prov });
      if (resolved?.key) {
        headers[headerName] = resolved.key;
      }
    } catch {
      // Ignore individual key resolution misses
    }
  }
  return headers;
}

/**
 * Call Python F.R.I.D.A.Y. AI /v1/embeddings endpoint using compatible real embedding providers.
 * Returns { ok: false, errorCode, message, statusCode } when unavailable rather than fabricating vectors.
 */
export async function generateEmbeddings({
  userId,
  requestId = '',
  texts,
  taskType = 'RETRIEVAL_DOCUMENT',
  provider = null,
  model = null
}) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return { ok: true, embeddings: [], provider: null, model: null, dimensions: 0, isMock: false };
  }

  const keyHeaders = await resolveUserEmbeddingHeaders(userId);
  try {
    const response = await fetch(`${getFridayAiUrl()}/v1/embeddings`, {
      method: 'POST',
      signal: AbortSignal.timeout(Math.max(config.AI_REQUEST_TIMEOUT_MS || 30000, 45000)),
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
        'X-User-Id': userId || 'system',
        'X-Request-Id': requestId || '',
        ...keyHeaders
      },
      body: JSON.stringify({
        texts,
        task_type: taskType,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {})
      })
    });

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        statusCode: 503,
        errorCode: 'EMBEDDING_SERVICE_UNAVAILABLE',
        message: 'Embedding endpoint returned a non-JSON response.'
      };
    }

    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.data || !Array.isArray(payload.data.embeddings)) {
      return {
        ok: false,
        statusCode: response.status || 503,
        errorCode: payload?.errorCode || 'EMBEDDING_FAILED',
        message: payload?.message || 'Embedding generation failed.'
      };
    }

    return {
      ok: true,
      provider: payload.data.provider || null,
      model: payload.data.model || null,
      dimensions: Number(payload.data.dimensions || 0),
      isMock: Boolean(payload.data.is_mock),
      embeddings: payload.data.embeddings
    };
  } catch (error) {
    logger.warn({ err: error?.message, requestId }, 'Embedding request failed; falling back to lexical mode');
    return {
      ok: false,
      statusCode: error?.name === 'AbortError' ? 504 : 503,
      errorCode: error?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'EMBEDDING_SERVICE_UNAVAILABLE',
      message: error?.message || 'Embedding service unreachable.'
    };
  }
}

export async function indexKnowledgeDocument({
  req,
  knowledgeBaseId,
  parsed,
  sizeBytes
}) {
  const filename = parsed.filename;
  const rawChunks = (parsed.chunks || []).filter((item) => typeof item.text === 'string' && item.text.trim());
  const contentHash =
    parsed.content_sha256 ||
    sha256Text(`${parsed.mime_type || ''}:${rawChunks.map((c) => c.text).join('\n')}`);

  const duplicateDoc = await prisma.knowledgeDocument.findFirst({
    where: {
      knowledgeBaseId,
      contentHash,
      status: 'INDEXED'
    },
    include: { _count: { select: { chunks: true } } }
  });

  if (duplicateDoc) {
    return {
      deduplicated: true,
      reindexed: false,
      duplicateOf: duplicateDoc.filename !== filename ? duplicateDoc.filename : null,
      document: {
        id: duplicateDoc.id,
        filename: duplicateDoc.filename,
        mimeType: duplicateDoc.mimeType,
        sizeBytes: duplicateDoc.sizeBytes,
        contentHash: duplicateDoc.contentHash,
        pageCount: duplicateDoc.pageCount,
        status: duplicateDoc.status,
        version: duplicateDoc.version,
        chunkCount: duplicateDoc._count.chunks,
        deduplicated: true,
        duplicateOf: duplicateDoc.filename !== filename ? duplicateDoc.filename : null,
        malwareScan: parsed.malware_scan
      }
    };
  }

  const existingByName = await prisma.knowledgeDocument.findUnique({
    where: {
      knowledgeBaseId_filename: { knowledgeBaseId, filename }
    }
  });
  const nextVersion = existingByName ? existingByName.version + 1 : 1;

  const processingDoc = existingByName
    ? await prisma.knowledgeDocument.update({
        where: { id: existingByName.id },
        data: {
          mimeType: parsed.mime_type,
          sizeBytes,
          contentHash,
          pageCount: parsed.page_count ?? null,
          metadata: JSON.stringify(parsed.metadata || {}),
          status: 'PROCESSING',
          errorMessage: null,
          version: nextVersion
        }
      })
    : await prisma.knowledgeDocument.create({
        data: {
          knowledgeBaseId,
          filename,
          mimeType: parsed.mime_type,
          sizeBytes,
          contentHash,
          pageCount: parsed.page_count ?? null,
          metadata: JSON.stringify(parsed.metadata || {}),
          status: 'PROCESSING',
          version: nextVersion
        }
      });

  const embedResult = await generateEmbeddings({
    userId: req.user?.id,
    requestId: req.id,
    texts: rawChunks.map((c) => c.text),
    taskType: 'RETRIEVAL_DOCUMENT'
  });

  if (!embedResult.ok && (embedResult.errorCode === 'PROVIDER_AUTH_FAILED' || embedResult.errorCode === 'PROVIDER_EMBEDDING_UNSUPPORTED')) {
    await prisma.knowledgeDocument.update({
      where: { id: processingDoc.id },
      data: { status: 'FAILED', errorMessage: embedResult.message }
    });
    const err = new Error(embedResult.message);
    err.statusCode = embedResult.statusCode || 400;
    err.errorCode = embedResult.errorCode;
    throw err;
  }

  const vectors = embedResult.ok ? embedResult.embeddings : [];
  const embeddingModel = embedResult.ok ? embedResult.model : null;
  const embeddingDims = embedResult.ok ? embedResult.dimensions : 0;

  await prisma.$transaction(async (tx) => {
    await tx.documentChunk.deleteMany({
      where: {
        knowledgeBaseId,
        OR: [{ documentId: processingDoc.id }, { title: filename }]
      }
    });
    if (rawChunks.length) {
      await tx.documentChunk.createMany({
        data: rawChunks.map((chunk, idx) => {
          const vec = Array.isArray(vectors[idx]) ? vectors[idx] : null;
          return {
            knowledgeBaseId,
            documentId: processingDoc.id,
            title: filename,
            content: chunk.text,
            tokenCount: chunk.token_count || Math.max(1, Math.ceil(chunk.text.length / 4)),
            chunkIndex: chunk.chunk_index ?? idx,
            pageNumber: chunk.page_number ?? null,
            sectionLabel: chunk.section_label ? String(chunk.section_label).slice(0, 191) : null,
            charStart: chunk.char_start ?? 0,
            charEnd: chunk.char_end ?? chunk.text.length,
            embeddingJson: vec ? JSON.stringify(vec) : null,
            embeddingModel,
            embeddingDims: vec ? embeddingDims || vec.length : 0,
            metadata: JSON.stringify({
              mimeType: parsed.mime_type,
              totalChars: parsed.total_chars,
              pageNumber: chunk.page_number ?? null,
              sectionLabel: chunk.section_label ?? null,
              embeddingProvider: embedResult.ok ? embedResult.provider : null
            })
          };
        })
      });
    }
    await tx.knowledgeDocument.update({
      where: { id: processingDoc.id },
      data: {
        status: 'INDEXED',
        errorMessage: embedResult.ok ? null : `Indexed without dense embeddings (${embedResult.errorCode || 'LEXICAL_ONLY'})`
      }
    });
  });

  return {
    deduplicated: false,
    reindexed: Boolean(existingByName),
    document: {
      id: processingDoc.id,
      filename,
      mimeType: parsed.mime_type,
      sizeBytes,
      contentHash,
      pageCount: parsed.page_count ?? null,
      status: 'INDEXED',
      version: nextVersion,
      reindexed: Boolean(existingByName),
      deduplicated: false,
      embeddingModel,
      embeddingDims,
      embeddingStatus: embedResult.ok ? (embedResult.isMock ? 'MOCK_EMBEDDED' : 'EMBEDDED') : 'LEXICAL_ONLY',
      chunkCount: rawChunks.length,
      malwareScan: parsed.malware_scan
    }
  };
}

/**
 * Load owner-isolated candidate chunks without dropping semantic-only matches via SQL LIKE filters,
 * compute query embedding once when stored chunk embeddings exist, and forward top candidates cleanly.
 */
export async function selectRagCandidates({
  userId,
  requestId = '',
  query,
  knowledgeBaseIds = null,
  maxCandidates = 18
}) {
  const kbFilter = Array.isArray(knowledgeBaseIds) && knowledgeBaseIds.length
    ? { knowledgeBaseId: { in: knowledgeBaseIds } }
    : {};

  const [kbCount, candidateRows] = await prisma.$transaction([
    prisma.knowledgeBase.count({ where: { userId } }),
    prisma.documentChunk.findMany({
      where: {
        knowledgeBase: { userId },
        ...kbFilter
      },
      orderBy: { createdAt: 'desc' },
      take: 300,
      select: {
        id: true,
        title: true,
        content: true,
        chunkIndex: true,
        pageNumber: true,
        sectionLabel: true,
        knowledgeBaseId: true,
        metadata: true,
        embeddingJson: true,
        embeddingModel: true,
        knowledgeBase: { select: { name: true } }
      }
    })
  ]);

  if (!candidateRows.length) {
    return { hasKnowledgeBase: kbCount > 0, queryEmbedding: null, chunks: [] };
  }

  const parsedVectors = candidateRows.map((row) => {
    if (!row.embeddingJson) return null;
    try {
      const vec = JSON.parse(row.embeddingJson);
      return Array.isArray(vec) && vec.length > 0 ? vec : null;
    } catch {
      return null;
    }
  });
  const hasStoredVectors = parsedVectors.some(Boolean);

  let queryEmbedding = null;
  let queryModel = null;
  if (hasStoredVectors) {
    const embRes = await generateEmbeddings({
      userId,
      requestId,
      texts: [query],
      taskType: 'RETRIEVAL_QUERY'
    });
    if (embRes.ok && Array.isArray(embRes.embeddings[0])) {
      queryEmbedding = embRes.embeddings[0];
      queryModel = embRes.model;
    }
  }

  const queryTerms = [...new Set((String(query || '').toLocaleLowerCase().match(/[\p{L}\p{N}_'-]{2,}/gu) || []))];
  const scored = candidateRows.map((row, idx) => {
    const vec = parsedVectors[idx];
    const compatibleModel = !queryModel || !row.embeddingModel || row.embeddingModel === queryModel;
    const semanticSim = queryEmbedding && vec && compatibleModel
      ? Math.max(0, cosineSimilarity(queryEmbedding, vec))
      : 0;

    const lower = row.content.toLocaleLowerCase();
    let overlap = 0;
    for (const term of queryTerms) {
      if (lower.includes(term)) overlap += 1;
    }
    const lexicalScore = queryTerms.length ? overlap / queryTerms.length : 0;

    return { row, vec, semanticSim, lexicalScore, compatibleModel };
  });

  const bySemantic = [...scored]
    .filter((item) => item.semanticSim > 0)
    .sort((a, b) => b.semanticSim - a.semanticSim)
    .slice(0, Math.ceil(maxCandidates * 0.7));
  const byLexical = [...scored]
    .filter((item) => item.lexicalScore > 0)
    .sort((a, b) => b.lexicalScore - a.lexicalScore)
    .slice(0, Math.ceil(maxCandidates * 0.5));

  const merged = new Map();
  for (const item of [...bySemantic, ...byLexical]) {
    if (!merged.has(item.row.id)) merged.set(item.row.id, item);
  }
  if (merged.size === 0) {
    for (const item of scored.slice(0, Math.min(8, scored.length))) {
      merged.set(item.row.id, item);
    }
  }

  const selected = [...merged.values()].slice(0, maxCandidates).map(({ row, vec, semanticSim, compatibleModel }) => {
    let parsedMeta = {};
    if (row.metadata) {
      try { parsedMeta = JSON.parse(row.metadata); } catch { parsedMeta = {}; }
    }
    return {
      id: row.id,
      source: `${row.knowledgeBase.name}/${row.title || 'document'}`,
      title: row.title || 'document',
      text: row.content,
      chunk_index: row.chunkIndex,
      page_number: row.pageNumber ?? parsedMeta.pageNumber ?? null,
      section_label: row.sectionLabel ?? parsedMeta.sectionLabel ?? null,
      mime_type: parsedMeta.mimeType || null,
      knowledge_base_id: row.knowledgeBaseId,
      ...(vec && compatibleModel ? { embedding: vec } : {}),
      ...(semanticSim > 0 ? { precomputed_semantic_score: semanticSim } : {})
    };
  });

  return {
    hasKnowledgeBase: kbCount > 0,
    queryEmbedding,
    chunks: selected
  };
}

