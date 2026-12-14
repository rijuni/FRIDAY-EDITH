import { Readable } from 'node:stream';
import { prisma } from '../repositories/prisma.js';
import { config } from '../config/index.js';
import { assertOwnership } from '../middleware/authorize.js';
import { auditService } from '../modules/audit/audit.service.js';
import { providerKeyService } from '../modules/secrets/providerKey.service.js';
import {
  indexKnowledgeDocument,
  resolveUserEmbeddingHeaders,
  selectRagCandidates
} from '../modules/knowledge/knowledge.service.js';
import {
  approveOrRejectMemory,
  createMemoryWithSemantics,
  extractMemoriesFromTurn,
  listAndSearchMemories,
  retrieveRelevantMemories,
  updateMemoryWithSemantics
} from '../modules/memory/memory.service.js';
import { logger } from '../utils/logger.js';

const SUPPORTED_DOCUMENT_MIME_TYPES = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'application/json', 'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]);

function getFridayAiUrl() {
  return process.env.FRIDAY_AI_SERVICE_URL || config.FRIDAY_AI_SERVICE_URL;
}

async function probeServiceHealth(url) {
  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(2500)
    });
    return {
      status: response.ok ? 'online' : 'degraded',
      httpStatus: response.status,
      latencyMs: Date.now() - startedAt
    };
  } catch {
    return {
      status: 'offline',
      httpStatus: null,
      latencyMs: Date.now() - startedAt
    };
  }
}

function buildConversationTitle(content) {
  const cleaned = String(content || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New F.R.I.D.A.Y. Session';
  return cleaned.length > 52 ? `${cleaned.slice(0, 49)}...` : cleaned;
}

function extractSseData(lines) {
  const result = { text: '', citations: null, metadata: {}, error: null, errorCode: null, done: false };
  for (const line of lines) {
    const trimmed = line.replace(/\r$/, '');
    if (!trimmed.startsWith('data: ')) continue;
    try {
      const parsed = JSON.parse(trimmed.slice(6));
      if (parsed.event === 'chunk' && typeof parsed.text === 'string') {
        result.text += parsed.text;
      } else if (parsed.event === 'citations' && Array.isArray(parsed.metadata?.citations)) {
        result.citations = parsed.metadata.citations;
      } else if (parsed.event === 'error') {
        result.error = parsed.message || 'The provider stream failed.';
        if (parsed.errorCode) result.errorCode = parsed.errorCode;
      } else if (parsed.event === 'done') {
        result.done = true;
      }
      for (const key of ['is_mock', 'provider', 'model', 'total_tokens', 'prompt_tokens', 'completion_tokens', 'fallback_from', 'fallback_provider']) {
        if (parsed.metadata?.[key] !== undefined) result.metadata[key] = parsed.metadata[key];
      }
    } catch {
      // Ignore partial or non-JSON data lines
    }
  }
  return result;
}

async function parseUploadedText({ req, filename, mimeType, content, encoding = 'utf8' }) {
  let fileBytes;
  if (encoding === 'base64') {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
      const error = new Error('File content is not valid base64.');
      error.statusCode = 400;
      throw error;
    }
    fileBytes = Buffer.from(content, 'base64');
    if (fileBytes.toString('base64') !== content) {
      const error = new Error('File content is not canonical base64.');
      error.statusCode = 400;
      throw error;
    }
  } else if (encoding === 'utf8') {
    fileBytes = Buffer.from(content, 'utf8');
  } else {
    const error = new Error('File content encoding is unsupported.');
    error.statusCode = 400;
    throw error;
  }
  if (fileBytes.length > 512 * 1024) {
    const error = new Error('File exceeds the 512 KB limit.');
    error.statusCode = 413;
    throw error;
  }
  const formData = new FormData();
  formData.append('file', new Blob([fileBytes], { type: mimeType }), filename);
  const response = await fetch(`${getFridayAiUrl()}/v1/documents/parse`, {
    method: 'POST',
    signal: AbortSignal.timeout(config.AI_REQUEST_TIMEOUT_MS),
    headers: {
      'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
      'X-User-Id': req.user.id,
      'X-Request-Id': req.id || ''
    },
    body: formData
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.message || 'Document validation failed');
    error.statusCode = response.status >= 500 ? 502 : response.status;
    error.errorCode = data?.errorCode || 'DOCUMENT_PARSE_FAILED';
    throw error;
  }
  return data?.data || {};
}

async function parseStreamedDocument(req, { filename, mimeType, signal }) {
  const internalUrl = new URL(`${getFridayAiUrl()}/v1/documents/parse-stream`);
  internalUrl.searchParams.set('filename', filename);
  const response = await fetch(internalUrl, {
    method: 'PUT',
    body: Readable.toWeb(req),
    duplex: 'half',
    signal,
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Mime-Type': mimeType,
      'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
      'X-User-Id': req.user.id,
      'X-Request-Id': req.id || ''
    }
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.data || payload.ownerUserId !== req.user.id) {
    const error = new Error(payload?.message || 'Document validation and parsing failed.');
    error.statusCode = response.status || 502;
    error.errorCode = payload?.errorCode || 'DOCUMENT_PARSE_FAILED';
    throw error;
  }
  return payload.data;
}

const CANONICAL_PROVIDER_MODELS = [
  { id: 'gpt-4o', label: 'OpenAI · GPT-4o', provider: 'openai', isDefaultForProvider: true },
  { id: 'gpt-4o-mini', label: 'OpenAI · GPT-4o Mini', provider: 'openai' },
  { id: 'gpt-4.1', label: 'OpenAI · GPT-4.1', provider: 'openai' },
  { id: 'claude-sonnet-4-6', label: 'Anthropic · Claude Sonnet 4.6', provider: 'anthropic', isDefaultForProvider: true },
  { id: 'claude-haiku-4-5-20251001', label: 'Anthropic · Claude Haiku 4.5', provider: 'anthropic' },
  { id: 'gemini-3.8-flash', label: 'Gemini · Gemini 3.8 Flash', provider: 'gemini', isDefaultForProvider: true },
  { id: 'gemini-3.5-flash', label: 'Gemini · Gemini 3.5 Flash', provider: 'gemini' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini · Gemini 3.5 Flash Lite', provider: 'gemini' }
];

function resolveModelProvider(modelId) {
  const norm = String(modelId || '').toLowerCase();
  if (norm.startsWith('gemini') || norm.includes('google')) return 'gemini';
  if (norm.startsWith('gpt') || norm.includes('openai') || norm.startsWith('o1') || norm.startsWith('o3') || norm.startsWith('o4')) return 'openai';
  if (norm.startsWith('claude') || norm.includes('anthropic')) return 'anthropic';
  return 'anthropic';
}

async function fetchFridayModels(req) {
  let systemModels = [];
  let providerMode = 'auto';

  try {
    const response = await fetch(`${getFridayAiUrl()}/v1/chat/models`, {
      headers: {
        'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
        'X-User-Id': req.user.id,
        'X-Request-Id': req.id || ''
      },
      signal: AbortSignal.timeout(config.AI_REQUEST_TIMEOUT_MS)
    });
    const payload = await response.json().catch(() => null);
    if (response.ok && payload?.data) {
      systemModels = Array.isArray(payload.data.models) ? payload.data.models : [];
      providerMode = payload.data.provider_mode || 'auto';
    }
  } catch (err) {
    logger.warn({ err: err?.message, requestId: req.id }, 'Upstream F.R.I.D.A.Y. model list probe failed');
  }

  // Load user's vaulted provider keys
  let userKeys = [];
  try {
    if (req.user?.id) {
      userKeys = await providerKeyService.listUserKeys({ userId: req.user.id });
    }
  } catch (err) {
    logger.warn({ err: err?.message, userId: req.user?.id }, 'Failed to retrieve user vaulted keys for model discovery');
  }

  const userProviders = new Set(userKeys.map((k) => k.provider.toLowerCase()));
  const defaultVaultProvider = userKeys.find((k) => k.isDefault)?.provider?.toLowerCase() || null;
  const systemModelIds = new Set(systemModels.map((m) => m.id));

  // Build merged model list
  const mergedModels = [];

  // 1. Add system models
  for (const m of systemModels) {
    const prov = m.provider || resolveModelProvider(m.id);
    const hasUserKey = userProviders.has(prov);
    const isMock = providerMode === 'mock';
    mergedModels.push({
      id: m.id,
      label: m.label || m.id,
      isAvailable: isMock || Boolean(m.isAvailable ?? true),
      configuredBy: hasUserKey ? 'user_vault' : (isMock ? 'mock' : 'system'),
      provider: prov,
      isDefaultForProvider: Boolean(m.is_default_for_provider),
      capabilities: m.capabilities || null
    });
  }

  // 2. Inject canonical models for providers unlocked via the user's personal Secret Vault
  for (const canon of CANONICAL_PROVIDER_MODELS) {
    if (userProviders.has(canon.provider) && !systemModelIds.has(canon.id)) {
      mergedModels.push({
        id: canon.id,
        label: canon.label,
        isAvailable: true,
        configuredBy: 'user_vault',
        provider: canon.provider,
        isDefaultForProvider: Boolean(canon.isDefaultForProvider)
      });
      systemModelIds.add(canon.id);
    }
  }

  // 3. Fallback: if no models are available, return canonical catalog as unconfigured
  if (mergedModels.length === 0) {
    for (const canon of CANONICAL_PROVIDER_MODELS) {
      mergedModels.push({
        id: canon.id,
        label: canon.label,
        isAvailable: false,
        configuredBy: 'unconfigured',
        provider: canon.provider,
        isDefaultForProvider: Boolean(canon.isDefaultForProvider)
      });
    }
  }

  const availablePool = mergedModels.filter((m) => m.isAvailable && m.configuredBy !== 'unconfigured');
  const preferredProvider =
    (defaultVaultProvider && availablePool.some((m) => m.provider === defaultVaultProvider) ? defaultVaultProvider : null) ||
    availablePool[0]?.provider ||
    null;
  const defaultModelEntry =
    availablePool.find((m) => m.provider === preferredProvider && m.isDefaultForProvider) ||
    availablePool.find((m) => m.provider === preferredProvider) ||
    availablePool[0] ||
    null;

  return {
    provider_mode: providerMode,
    default_provider: preferredProvider,
    default_model: defaultModelEntry?.id || null,
    models: mergedModels,
    user_configured_providers: [...userProviders]
  };
}

export async function createConversation(req, res, next) {
  try {
    const { title, modelPreference, systemPrompt } = req.body;
    const conversation = await prisma.conversation.create({
      data: {
        userId: req.user.id,
        title: title || 'New F.R.I.D.A.Y. Session',
        modelPreference: modelPreference || 'gpt-4o',
        systemPrompt: systemPrompt || 'You are F.R.I.D.A.Y., a high-intelligence AI assistant.'
      }
    });

    res.status(201).json({
      status: 'success',
      data: { conversation }
    });
  } catch (error) {
    next(error);
  }
}

export async function listConversations(req, res, next) {
  try {
    const limit = Number(req.query?.limit ?? 25);
    const offset = Number(req.query?.offset ?? 0);
    const search = String(req.query?.search || '').trim();
    const where = {
      userId: req.user.id,
      isArchived: req.query?.archived === 'true',
      ...(search ? { title: { contains: search } } : {})
    };

    const [conversations, total] = await prisma.$transaction([
      prisma.conversation.findMany({
        where,
        orderBy: [{ isPinned: 'desc' }, { updatedAt: 'desc' }],
        skip: offset,
        take: limit
      }),
      prisma.conversation.count({ where })
    ]);

    res.status(200).json({
      status: 'success',
      data: {
        conversations,
        pagination: {
          total,
          limit,
          offset,
          hasMore: offset + conversations.length < total
        }
      }
    });
  } catch (error) {
    next(error);
  }
}

export async function updateConversation(req, res, next) {
  try {
    const existing = await prisma.conversation.findUnique({
      where: { id: req.params.id },
      select: { id: true, userId: true }
    });
    if (!existing) {
      return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Conversation not found' });
    }
    assertOwnership(existing.userId, req.user);

    const conversation = await prisma.conversation.update({
      where: { id: existing.id },
      data: req.body
    });
    res.status(200).json({ status: 'success', data: { conversation } });
  } catch (error) {
    next(error);
  }
}

export async function getRuntimeStatus(req, res, next) {
  try {
    let dbStatus = 'online';
    const dbStart = Date.now();
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      dbStatus = 'offline';
    }
    const dbLatencyMs = Date.now() - dbStart;

    const fridayAi = await probeServiceHealth(`${getFridayAiUrl()}/v1/health/ready`);

    res.status(200).json({
      status: 'success',
      data: {
        version: '2.1.0',
        timestamp: new Date().toISOString(),
        subsystems: {
          api: { status: 'online', latencyMs: 0 },
          database: { status: dbStatus, latencyMs: dbLatencyMs },
          fridayAi
        }
      }
    });
  } catch (error) {
    next(error);
  }
}

export async function listModels(req, res, next) {
  try {
    res.status(200).json({ status: 'success', data: await fetchFridayModels(req) });
  } catch (error) {
    logger.warn({ err: error?.message, requestId: req.id }, 'F.R.I.D.A.Y. model list is unavailable');
    res.status(503).json({ status: 'error', statusCode: 503, errorCode: 'AI_SERVICE_UNAVAILABLE', message: 'F.R.I.D.A.Y. provider configuration is unavailable.' });
  }
}

export async function submitSupportReport(req, res, next) {
  try {
    const { category, subject, description, includeDiagnostics } = req.body;
    const referenceId = `SUP-${Date.now().toString(36).toUpperCase()}`;

    const entry = await auditService.logEvent({
      action: 'SUPPORT_REPORT_SUBMITTED',
      userId: req.user.id,
      resourceType: 'SUPPORT_TICKET',
      resourceId: referenceId,
      details: {
        referenceId,
        category,
        subject,
        description,
        includeDiagnostics: Boolean(includeDiagnostics),
        platformVersion: '2.1.0'
      },
      ip: req.ip
    });

    res.status(201).json({
      status: 'success',
      data: {
        report: {
          id: referenceId,
          category,
          subject,
          status: 'SUBMITTED',
          createdAt: entry?.createdAt || new Date().toISOString()
        }
      }
    });
  } catch (error) {
    next(error);
  }
}

export async function uploadAttachment(req, res, next) {
  try {
    const conversationId = req.params.id;
    const { filename, mimeType, content, encoding = 'utf8' } = req.body;

    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, userId: true }
    });

    if (!conversation) {
      return res.status(404).json({
        status: 'fail',
        statusCode: 404,
        message: 'Conversation not found'
      });
    }

    assertOwnership(conversation.userId, req.user);

    let parsedData;
    try {
      parsedData = await parseUploadedText({ req, filename, mimeType, content, encoding });
    } catch (error) {
      if (error.statusCode) throw error;
      return res.status(502).json({
        status: 'error',
        statusCode: 502,
        errorCode: 'AI_UPSTREAM_ERROR',
        message: 'Failed to connect to F.R.I.D.A.Y. AI document parser service'
      });
    }

    const parsedContent = Array.isArray(parsedData.chunks)
      ? parsedData.chunks.map((c) => c.text || '').join('')
      : content;

    const attachment = await prisma.attachment.create({
      data: {
        conversationId,
        filename: parsedData.filename || filename,
        mimeType: parsedData.mime_type || mimeType,
        sizeBytes: parsedData.total_bytes || (encoding === 'base64' ? Buffer.from(content, 'base64').length : Buffer.byteLength(content, 'utf8')),
        storagePath: 'parsed-text',
        parsedContent
      },
      select: {
        id: true,
        conversationId: true,
        filename: true,
        mimeType: true,
        sizeBytes: true,
        createdAt: true
      }
    });

    await auditService.logEvent({
      action: 'ATTACHMENT_UPLOADED',
      userId: req.user.id,
      resourceType: 'ATTACHMENT',
      resourceId: attachment.id,
      details: { conversationId, filename: attachment.filename, mimeType: attachment.mimeType, sizeBytes: attachment.sizeBytes, malwareScan: parsedData.malware_scan },
      ip: req.ip
    });

    return res.status(201).json({
      status: 'success',
      data: {
        attachment: {
          ...attachment,
          chunkCount: parsedData.chunk_count ?? 1,
          totalChars: parsedData.total_chars ?? parsedContent.length,
          malwareScan: parsedData.malware_scan
        }
      }
    });
  } catch (error) {
    next(error);
  }
}

export async function uploadAttachmentStream(req, res, next) {
  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => abortController.abort('upload_timeout'), 2 * 60 * 60 * 1000);
  const handleDisconnect = () => {
    if (!res.writableEnded) abortController.abort('client_disconnect');
  };
  req.on('aborted', handleDisconnect);
  res.on('close', handleDisconnect);
  try {
    const conversationId = req.params.id;
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, userId: true }
    });
    if (!conversation) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Conversation not found' });
    assertOwnership(conversation.userId, req.user);

    const filename = req.query.filename;
    const mimeType = String(req.headers['x-file-mime-type'] || '').split(';', 1)[0].trim().toLowerCase();
    if (!filename || !SUPPORTED_DOCUMENT_MIME_TYPES.has(mimeType)) {
      return res.status(400).json({ status: 'fail', statusCode: 400, message: 'A supported filename and document MIME type are required.' });
    }
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > 1024 * 1024 * 1024) {
      return res.status(413).json({ status: 'fail', statusCode: 413, message: 'Attachment exceeds the 1 GB upload limit.' });
    }

    const parsedData = await parseStreamedDocument(req, { filename, mimeType, signal: abortController.signal });
    const parsedContent = Array.isArray(parsedData.chunks)
      ? parsedData.chunks.map((chunk) => chunk.text || '').join('\n')
      : '';
    const attachment = await prisma.attachment.create({
      data: {
        conversationId,
        filename: parsedData.filename || filename,
        mimeType: parsedData.mime_type || mimeType,
        sizeBytes: parsedData.total_bytes || Number(contentLength) || 0,
        storagePath: 'parsed-text',
        parsedContent
      },
      select: { id: true, conversationId: true, filename: true, mimeType: true, sizeBytes: true, createdAt: true }
    });
    await auditService.logEvent({
      action: 'ATTACHMENT_UPLOADED', userId: req.user.id,
      resourceType: 'ATTACHMENT', resourceId: attachment.id,
      details: { conversationId, filename: attachment.filename, mimeType: attachment.mimeType, sizeBytes: attachment.sizeBytes, malwareScan: parsedData.malware_scan },
      ip: req.ip
    });
    return res.status(201).json({
      status: 'success',
      data: {
        attachment: {
          ...attachment,
          chunkCount: parsedData.chunk_count ?? 1,
          totalChars: parsedData.total_chars ?? parsedContent.length,
          malwareScan: parsedData.malware_scan
        }
      }
    });
  } catch (error) {
    if (error?.name === 'AbortError' && !res.writableEnded) {
      const timedOut = abortController.signal.reason === 'upload_timeout';
      if (!res.headersSent) return res.status(timedOut ? 504 : 499).json({
        status: 'error', statusCode: timedOut ? 504 : 499,
        message: timedOut ? 'Attachment upload timed out.' : 'Attachment upload was interrupted.'
      });
      return;
    }
    if (error?.statusCode && !res.headersSent) {
      return res.status(error.statusCode).json({ status: 'error', statusCode: error.statusCode, errorCode: error.errorCode, message: error.message });
    }
    next(error);
  } finally {
    clearTimeout(timeoutHandle);
    req.off('aborted', handleDisconnect);
    res.off('close', handleDisconnect);
  }
}

export async function listKnowledgeBases(req, res, next) {
  try {
    const knowledgeBases = await prisma.knowledgeBase.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { chunks: true } } }
    });
    res.status(200).json({ status: 'success', data: { knowledgeBases } });
  } catch (error) { next(error); }
}

export async function createKnowledgeBase(req, res, next) {
  try {
    const knowledgeBase = await prisma.knowledgeBase.create({
      data: { userId: req.user.id, name: req.body.name, description: req.body.description || null }
    });
    res.status(201).json({ status: 'success', data: { knowledgeBase } });
  } catch (error) { next(error); }
}

export async function deleteKnowledgeBase(req, res, next) {
  try {
    const result = await prisma.knowledgeBase.deleteMany({
      where: { id: req.params.id, userId: req.user.id }
    });
    if (!result.count) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Knowledge base not found' });
    res.status(200).json({ status: 'success', message: 'Knowledge base and its indexed chunks were deleted' });
  } catch (error) { next(error); }
}

export async function listKnowledgeDocuments(req, res, next) {
  try {
    const knowledgeBase = await prisma.knowledgeBase.findFirst({
      where: { id: req.params.id, userId: req.user.id },
      select: { id: true }
    });
    if (!knowledgeBase) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Knowledge base not found' });

    const kbDocs = await prisma.knowledgeDocument.findMany({
      where: { knowledgeBaseId: knowledgeBase.id },
      orderBy: [{ updatedAt: 'desc' }, { filename: 'asc' }],
      include: { _count: { select: { chunks: true } } }
    });

    if (kbDocs.length > 0) {
      const documents = kbDocs.map((doc) => ({
        id: doc.id,
        filename: doc.filename,
        mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes,
        contentHash: doc.contentHash,
        pageCount: doc.pageCount,
        status: doc.status,
        errorMessage: doc.errorMessage,
        version: doc.version,
        chunkCount: doc._count.chunks,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt
      }));
      return res.status(200).json({ status: 'success', data: { documents } });
    }

    const chunks = await prisma.documentChunk.findMany({
      where: { knowledgeBaseId: knowledgeBase.id },
      select: { title: true, chunkIndex: true, tokenCount: true, createdAt: true },
      orderBy: [{ title: 'asc' }, { chunkIndex: 'asc' }],
      take: 5000
    });
    const byTitle = new Map();
    for (const chunk of chunks) {
      const doc = byTitle.get(chunk.title) || { filename: chunk.title, status: 'INDEXED', chunkCount: 0, createdAt: chunk.createdAt };
      doc.chunkCount += 1;
      if (chunk.createdAt > doc.createdAt) doc.createdAt = chunk.createdAt;
      byTitle.set(chunk.title, doc);
    }
    res.status(200).json({ status: 'success', data: { documents: [...byTitle.values()] } });
  } catch (error) { next(error); }
}

export async function ingestKnowledgeDocument(req, res, next) {
  try {
    const knowledgeBase = await prisma.knowledgeBase.findFirst({
      where: { id: req.params.id, userId: req.user.id }, select: { id: true }
    });
    if (!knowledgeBase) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Knowledge base not found' });
    const parsed = await parseUploadedText({ req, ...req.body });
    const fileSizeBytes = parsed.total_bytes || (req.body.encoding === 'base64'
      ? Buffer.from(req.body.content, 'base64').length
      : Buffer.byteLength(req.body.content, 'utf8'));
    const indexed = await indexKnowledgeDocument({
      req,
      knowledgeBaseId: knowledgeBase.id,
      parsed,
      sizeBytes: fileSizeBytes
    });
    await auditService.logEvent({
      action: 'KNOWLEDGE_DOCUMENT_INGESTED', userId: req.user.id,
      resourceType: 'KNOWLEDGE_BASE', resourceId: knowledgeBase.id,
      details: {
        filename: parsed.filename,
        chunkCount: indexed.document.chunkCount,
        sizeBytes: fileSizeBytes,
        deduplicated: indexed.deduplicated,
        reindexed: indexed.reindexed,
        malwareScan: parsed.malware_scan
      },
      ip: req.ip
    });
    res.status(indexed.deduplicated ? 200 : 201).json({
      status: 'success',
      data: { document: indexed.document }
    });
  } catch (error) {
    if (error?.statusCode && !res.headersSent) {
      return res.status(error.statusCode).json({ status: 'error', statusCode: error.statusCode, errorCode: error.errorCode, message: error.message });
    }
    next(error);
  }
}

export async function ingestKnowledgeDocumentStream(req, res, next) {
  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => abortController.abort('upload_timeout'), 2 * 60 * 60 * 1000);
  const handleDisconnect = () => {
    if (!res.writableEnded) abortController.abort('client_disconnect');
  };
  req.on('aborted', handleDisconnect);
  res.on('close', handleDisconnect);
  try {
    const knowledgeBase = await prisma.knowledgeBase.findFirst({
      where: { id: req.params.id, userId: req.user.id }, select: { id: true }
    });
    if (!knowledgeBase) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Knowledge base not found' });

    const filename = req.query.filename;
    const mimeType = String(req.headers['x-file-mime-type'] || '').split(';', 1)[0].trim().toLowerCase();
    if (!filename || !mimeType || !SUPPORTED_DOCUMENT_MIME_TYPES.has(mimeType)) {
      return res.status(400).json({ status: 'fail', statusCode: 400, message: 'A supported filename and document MIME type are required.' });
    }
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > 1024 * 1024 * 1024) {
      return res.status(413).json({ status: 'fail', statusCode: 413, message: 'Document exceeds the 1 GB upload limit.' });
    }

    const parsed = await parseStreamedDocument(req, { filename, mimeType, signal: abortController.signal });
    const indexed = await indexKnowledgeDocument({
      req,
      knowledgeBaseId: knowledgeBase.id,
      parsed,
      sizeBytes: parsed.total_bytes || 0
    });
    await auditService.logEvent({
      action: 'KNOWLEDGE_DOCUMENT_INGESTED', userId: req.user.id,
      resourceType: 'KNOWLEDGE_BASE', resourceId: knowledgeBase.id,
      details: {
        filename: parsed.filename,
        chunkCount: indexed.document.chunkCount,
        sizeBytes: parsed.total_bytes,
        deduplicated: indexed.deduplicated,
        reindexed: indexed.reindexed,
        malwareScan: parsed.malware_scan
      },
      ip: req.ip
    });
    res.status(indexed.deduplicated ? 200 : 201).json({
      status: 'success',
      data: { document: indexed.document }
    });
  } catch (error) {
    if (error?.name === 'AbortError' && !res.writableEnded) {
      const timedOut = abortController.signal.reason === 'upload_timeout';
      if (!res.headersSent) return res.status(timedOut ? 504 : 499).json({
        status: 'error', statusCode: timedOut ? 504 : 499,
        message: timedOut ? 'Document upload timed out.' : 'Document upload was interrupted.'
      });
      return;
    }
    if (error?.statusCode && !res.headersSent) {
      return res.status(error.statusCode).json({ status: 'error', statusCode: error.statusCode, errorCode: error.errorCode, message: error.message });
    }
    next(error);
  } finally {
    clearTimeout(timeoutHandle);
    req.off('aborted', handleDisconnect);
    res.off('close', handleDisconnect);
  }
}

export async function deleteKnowledgeDocument(req, res, next) {
  try {
    const knowledgeBase = await prisma.knowledgeBase.findFirst({
      where: { id: req.params.id, userId: req.user.id }, select: { id: true }
    });
    if (!knowledgeBase) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Knowledge base not found' });
    const filename = req.body?.filename || req.params?.filename;
    const deletedCount = await prisma.$transaction(async (tx) => {
      const chunkRes = await tx.documentChunk.deleteMany({
        where: { knowledgeBaseId: knowledgeBase.id, title: filename }
      });
      const docRes = await tx.knowledgeDocument.deleteMany({
        where: { knowledgeBaseId: knowledgeBase.id, filename }
      });
      return chunkRes.count + docRes.count;
    });
    if (!deletedCount) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Document not found' });
    res.status(200).json({ status: 'success', message: 'Document and indexed chunks deleted' });
  } catch (error) { next(error); }
}

export async function listMemories(req, res, next) {
  try {
    const memories = await listAndSearchMemories({
      userId: req.user.id,
      query: req.query?.q || '',
      status: req.query?.status || null,
      memoryType: req.query?.memoryType || null,
      requestId: req.id || ''
    });
    res.status(200).json({ status: 'success', data: { memories } });
  } catch (error) { next(error); }
}

export async function createMemory(req, res, next) {
  try {
    const result = await createMemoryWithSemantics({
      userId: req.user.id,
      category: req.body.category,
      memoryType: req.body.memoryType,
      content: req.body.content,
      importance: req.body.importance,
      confidence: req.body.confidence,
      status: req.body.status,
      sourceConversationId: req.body.sourceConversationId || null,
      requestId: req.id || ''
    });
    if (result.ignored) {
      return res.status(400).json({ status: 'fail', statusCode: 400, message: result.reason });
    }
    res.status(result.deduplicated ? 200 : 201).json({
      status: 'success',
      data: { memory: result.memory, deduplicated: result.deduplicated, conflict: result.conflict }
    });
  } catch (error) { next(error); }
}

export async function updateMemory(req, res, next) {
  try {
    const memory = await updateMemoryWithSemantics({
      userId: req.user.id,
      id: req.params.id,
      category: req.body.category,
      memoryType: req.body.memoryType,
      content: req.body.content,
      importance: req.body.importance,
      status: req.body.status,
      requestId: req.id || ''
    });
    if (!memory) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Memory not found' });
    res.status(200).json({ status: 'success', data: { memory } });
  } catch (error) { next(error); }
}

export async function approveMemory(req, res, next) {
  try {
    const memory = await approveOrRejectMemory({
      userId: req.user.id,
      id: req.params.id,
      action: 'approve',
      category: req.body?.category,
      memoryType: req.body?.memoryType,
      content: req.body?.content,
      requestId: req.id || ''
    });
    if (!memory) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Memory not found' });
    res.status(200).json({ status: 'success', data: { memory } });
  } catch (error) { next(error); }
}

export async function rejectMemory(req, res, next) {
  try {
    const result = await approveOrRejectMemory({
      userId: req.user.id,
      id: req.params.id,
      action: 'reject',
      requestId: req.id || ''
    });
    if (!result) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Memory not found' });
    res.status(200).json({ status: 'success', message: 'Memory suggestion dismissed' });
  } catch (error) { next(error); }
}

export async function deleteMemory(req, res, next) {
  try {
    const result = await prisma.memoryItem.deleteMany({ where: { id: req.params.id, userId: req.user.id } });
    if (!result.count) return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Memory not found' });
    res.status(200).json({ status: 'success', message: 'Memory deleted' });
  } catch (error) { next(error); }
}

export async function getConversation(req, res, next) {
  try {
    const conversation = await prisma.conversation.findUnique({
      where: { id: req.params.id },
      include: {
        messages: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: {
            attachments: {
              select: {
                id: true,
                filename: true,
                mimeType: true,
                sizeBytes: true,
                createdAt: true
              }
            }
          }
        }
      }
    });

    if (!conversation) {
      return res.status(404).json({
        status: 'fail',
        statusCode: 404,
        message: 'Conversation not found'
      });
    }

    assertOwnership(conversation.userId, req.user);

    res.status(200).json({
      status: 'success',
      data: { conversation }
    });
  } catch (error) {
    next(error);
  }
}

export async function deleteConversation(req, res, next) {
  try {
    const existing = await prisma.conversation.findUnique({
      where: { id: req.params.id },
      select: { id: true, userId: true }
    });

    if (!existing) {
      return res.status(404).json({
        status: 'fail',
        statusCode: 404,
        message: 'Conversation not found'
      });
    }

    assertOwnership(existing.userId, req.user);

    await prisma.conversation.delete({ where: { id: existing.id } });
    res.status(200).json({
      status: 'success',
      message: 'Conversation deleted'
    });
  } catch (error) {
    next(error);
  }
}

export async function reviseMessage(req, res, next) {
  try {
    const conversation = await prisma.conversation.findUnique({
      where: { id: req.params.id },
      select: { id: true, userId: true }
    });
    if (!conversation) {
      return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Conversation not found' });
    }
    assertOwnership(conversation.userId, req.user);

    const revised = await prisma.$transaction(async (tx) => {
      const messages = await tx.message.findMany({
        where: { conversationId: conversation.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, role: true }
      });
      const index = messages.findIndex((message) => message.id === req.params.messageId);
      if (index < 0 || messages[index].role !== 'user') return null;
      const following = messages.slice(index + 1);
      // Editing a turn invalidates its assistant answer and later assistant-only continuation.
      if (following.some((message) => message.role !== 'assistant')) {
        const error = new Error('Only the latest user turn can be edited.');
        error.statusCode = 409;
        throw error;
      }
      if (following.length) {
        await tx.message.deleteMany({ where: { id: { in: following.map((message) => message.id) } } });
      }
      const message = await tx.message.update({
        where: { id: req.params.messageId },
        data: { content: req.body.content }
      });
      await tx.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } });
      return message;
    });

    if (!revised) {
      return res.status(404).json({ status: 'fail', statusCode: 404, message: 'User message not found' });
    }
    res.status(200).json({ status: 'success', data: { message: revised } });
  } catch (error) {
    next(error);
  }
}

export async function sendMessage(req, res, next) {
  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => abortController.abort('timeout'), config.AI_STREAM_TIMEOUT_MS);
  let clientDisconnected = false;

  const handleClientClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      abortController.abort('client_disconnect');
    }
  };
  res.on('close', handleClientClose);

  try {
    const {
      content,
      model,
      temperature,
      systemPrompt,
      attachmentIds = [],
      knowledgeBaseIds = null,
      ragTopK = null
    } = req.body;
    const conversationId = req.params.id;
    const uniqueAttachmentIds = [...new Set(attachmentIds)];

    // 1. Verify conversation existence & strict ownership
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        messages: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 20,
          include: {
            attachments: {
              select: { id: true, filename: true, mimeType: true, parsedContent: true }
            }
          }
        }
      }
    });

    if (!conversation) {
      return res.status(404).json({
        status: 'fail',
        statusCode: 404,
        message: 'Conversation not found'
      });
    }

    assertOwnership(conversation.userId, req.user);
    const previousMessages = [...conversation.messages].reverse();
    const lastPreviousMessage = previousMessages.at(-1);
    const isPersistedRetry = lastPreviousMessage?.role === 'user' && lastPreviousMessage.content === content;

    let linkedAttachments = [];
    if (uniqueAttachmentIds.length > 0) {
      linkedAttachments = await prisma.attachment.findMany({
        where: {
          id: { in: uniqueAttachmentIds },
          conversationId
        },
        select: {
          id: true,
          filename: true,
          mimeType: true,
          sizeBytes: true,
          parsedContent: true
        }
      });

      if (linkedAttachments.length !== uniqueAttachmentIds.length) {
        return res.status(400).json({
          status: 'fail',
          statusCode: 400,
          message: 'One or more attachments are invalid or do not belong to this conversation'
        });
      }
    } else if (isPersistedRetry && lastPreviousMessage.attachments.length > 0) {
      linkedAttachments = lastPreviousMessage.attachments;
    }

    // Retrieval data is loaded only through the authenticated owner's relations.
    const ragContext = await selectRagCandidates({
      userId: req.user.id,
      requestId: req.id || '',
      query: content,
      knowledgeBaseIds
    });
    const memories = await retrieveRelevantMemories({
      userId: req.user.id,
      query: content,
      existingQueryEmbedding: ragContext.queryEmbedding,
      limit: 12,
      requestId: req.id || ''
    });

    // 2. Persist user message, link attachments, and assign initial title if default
    const shouldRetitle =
      previousMessages.length === 0 &&
      (conversation.title === 'New F.R.I.D.A.Y. Session' || conversation.title === 'New Conversation');

    await prisma.$transaction(async (tx) => {
      if (!isPersistedRetry) {
        const userMessage = await tx.message.create({
          data: { conversationId, role: 'user', content }
        });

        if (linkedAttachments.length > 0) {
          await tx.attachment.updateMany({
            where: { id: { in: linkedAttachments.map((a) => a.id) }, conversationId },
            data: { messageId: userMessage.id }
          });
        }
      }

      await tx.conversation.update({
        where: { id: conversationId },
        data: {
          ...(shouldRetitle ? { title: buildConversationTitle(content) } : {}),
          modelPreference: model || conversation.modelPreference || 'gpt-4o',
          systemPrompt: systemPrompt || conversation.systemPrompt || 'You are F.R.I.D.A.Y.',
          updatedAt: new Date()
        }
      });
    });

    // 3. Assemble payload for authenticated Python Friday AI service (preserving within MAX_PROMPT_CHARS)
    const formatWithAttachments = (baseText, atts) => {
      if (!Array.isArray(atts) || atts.length === 0) return baseText;
      const blocks = atts.map((a) => {
        const excerpt = String(a.parsedContent || '').slice(0, 10000);
        return `[Attached File: ${a.filename} (${a.mimeType})]\n${excerpt}`;
      });
      const combined = `${baseText}\n\n${blocks.join('\n\n')}`;
      return combined.length > 32000 ? `${combined.slice(0, 31980)}\n[truncated]` : combined;
    };

    const formattedMessages = previousMessages.map((m) => ({
      role: m.role,
      content: formatWithAttachments(m.content, m.attachments)
    }));
    if (!isPersistedRetry) {
      formattedMessages.push({
        role: 'user',
        content: formatWithAttachments(content, linkedAttachments)
      });
    }

    const aiPayload = {
      model: model || conversation.modelPreference || 'gpt-4o',
      messages: formattedMessages,
      system_prompt: `${systemPrompt || conversation.systemPrompt || 'You are F.R.I.D.A.Y.'}`,
      knowledge_chunks: ragContext.chunks,
      has_knowledge_base: ragContext.hasKnowledgeBase,
      ...(ragContext.queryEmbedding ? { query_embedding: ragContext.queryEmbedding } : {}),
      ...(typeof ragTopK === 'number' ? { rag_top_k: ragTopK } : {}),
      ...(Array.isArray(knowledgeBaseIds) && knowledgeBaseIds.length
        ? { rag_filters: { knowledge_base_ids: knowledgeBaseIds } }
        : {}),
      memories,
      ...(typeof temperature === 'number' ? { temperature } : {})
    };

    const userEmbedHeaders = await resolveUserEmbeddingHeaders(req.user.id);

    // 4. Resolve provider-specific API key & execute with graceful real-provider failover
    // (Never falls back to MockProvider when a real provider fails.)
    const effectiveModel = model || conversation.modelPreference || 'gpt-4o';
    const targetProvider = resolveModelProvider(effectiveModel);

    const resolveKeyForProvider = async (providerName) => {
      try {
        const keyInfo = await providerKeyService.resolveActiveKey({
          userId: req.user.id,
          provider: providerName
        });
        return keyInfo?.key || null;
      } catch {
        return null;
      }
    };

    const ERROR_STATUS_MAP = {
      PROVIDER_AUTH_FAILED: 401,
      PROVIDER_RATE_LIMITED: 429,
      PROVIDER_MODEL_UNSUPPORTED: 400,
      MODEL_NOT_AVAILABLE: 400,
      PROVIDER_NOT_CONFIGURED: 503,
      PROVIDER_UNAVAILABLE: 503,
      PROVIDER_TIMEOUT: 504
    };

    const SAFE_PROVIDER_MESSAGES = {
      PROVIDER_NOT_CONFIGURED: 'The selected AI provider is not configured with an API key.',
      MODEL_NOT_AVAILABLE: 'The selected model is not available in the configured provider.',
      PROVIDER_AUTH_FAILED: 'Authentication failed for this AI provider. Check or update the API key in Settings.',
      PROVIDER_RATE_LIMITED: 'Rate limit or quota reached for this AI provider. Retry shortly or switch models.',
      PROVIDER_MODEL_UNSUPPORTED: 'The selected model is not supported by this provider.',
      PROVIDER_TIMEOUT: 'The AI provider timed out before responding.',
      PROVIDER_UNAVAILABLE: 'The selected AI provider is currently unavailable.'
    };

    const TRANSIENT_FAILOVER_CODES = new Set(['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'PROVIDER_RATE_LIMITED']);

    const openUpstreamAttempt = async (modelToTry, keyToUse) => {
      const attemptPayload = { ...aiPayload, model: modelToTry };
      const resp = await fetch(`${getFridayAiUrl()}/v1/chat/stream`, {
        method: 'POST',
        signal: abortController.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
          'X-User-Id': req.user.id,
          'X-Request-Id': req.id || '',
          ...userEmbedHeaders,
          ...(keyToUse ? { 'X-Provider-Api-Key': keyToUse } : {})
        },
        body: JSON.stringify(attemptPayload)
      });

      if (!resp.ok || !resp.body) {
        let errJson = null;
        try { errJson = await resp.json(); } catch { /* ignore */ }
        const code = errJson?.errorCode || 'AI_UPSTREAM_ERROR';
        const status = ERROR_STATUS_MAP[code] || (resp.status >= 400 ? resp.status : 502);
        return { ok: false, statusCode: status, errorCode: code, message: SAFE_PROVIDER_MESSAGES[code] || errJson?.message || 'Failed to connect to F.R.I.D.A.Y. AI service.' };
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let initialChunkText = '';
      let lineBuf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        initialChunkText += text;
        lineBuf += text;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';
        const peek = extractSseData(lines);
        if (peek.error) {
          await reader.cancel().catch(() => { });
          const code = peek.errorCode || 'PROVIDER_UNAVAILABLE';
          return {
            ok: false,
            statusCode: ERROR_STATUS_MAP[code] || 503,
            errorCode: code,
            message: SAFE_PROVIDER_MESSAGES[code] || peek.error
          };
        }
        if (peek.text || peek.citations || peek.done || initialChunkText.includes('event: thinking')) {
          return { ok: true, reader, decoder, initialChunkText, preLineBuf: lineBuf };
        }
      }

      // Stream ended after initial read without explicit error
      if (lineBuf) {
        const peekLast = extractSseData([lineBuf]);
        if (peekLast.error) {
          const code = peekLast.errorCode || 'PROVIDER_UNAVAILABLE';
          return {
            ok: false,
            statusCode: ERROR_STATUS_MAP[code] || 503,
            errorCode: code,
            message: SAFE_PROVIDER_MESSAGES[code] || peekLast.error
          };
        }
      }
      return { ok: true, reader, decoder, initialChunkText, preLineBuf: lineBuf };
    };

    const primaryKey = await resolveKeyForProvider(targetProvider);
    let activeStream = await openUpstreamAttempt(effectiveModel, primaryKey);
    let activeFallbackMeta = null;

    if (!activeStream.ok && TRANSIENT_FAILOVER_CODES.has(activeStream.errorCode)) {
      let modelCatalog = null;
      try {
        modelCatalog = await fetchFridayModels(req);
      } catch {
        modelCatalog = null;
      }

      if (modelCatalog && modelCatalog.provider_mode !== 'mock') {
        const triedProviders = new Set([targetProvider]);
        const fallbackCandidates = [];
        for (const m of modelCatalog.models || []) {
          if (!m.isAvailable || m.configuredBy === 'mock' || m.configuredBy === 'unconfigured') continue;
          if (triedProviders.has(m.provider)) continue;
          triedProviders.add(m.provider);
          fallbackCandidates.push(m);
        }

        for (const cand of fallbackCandidates) {
          const candKey = await resolveKeyForProvider(cand.provider);
          logger.warn(
            { failedProvider: targetProvider, failedModel: effectiveModel, fallbackProvider: cand.provider, fallbackModel: cand.id, requestId: req.id },
            'Primary real AI provider unavailable; attempting graceful failover to alternate real provider'
          );
          const attempt = await openUpstreamAttempt(cand.id, candKey);
          if (attempt.ok) {
            activeStream = attempt;
            activeFallbackMeta = { fallback_from: effectiveModel, fallback_provider: cand.provider };
            break;
          }
        }
      }
    }

    if (!activeStream.ok) {
      return res.status(activeStream.statusCode).json({
        status: 'error',
        statusCode: activeStream.statusCode,
        errorCode: activeStream.errorCode,
        message: activeStream.message
      });
    }

    // 5. Pipe SSE stream to client with buffered partial-line assembly
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    let fullAssistantResponse = '';
    let assistantMetadata = activeFallbackMeta ? { ...activeFallbackMeta } : {};
    let upstreamStreamError = null;
    let upstreamStreamCompleted = false;
    let sseLineBuffer = '';

    if (activeFallbackMeta && !clientDisconnected && !res.writableEnded) {
      res.write(`event: meta\ndata: ${JSON.stringify({ event: 'meta', text: '', metadata: activeFallbackMeta })}\n\n`);
    }

    const consumeChunkText = (chunkText) => {
      if (!chunkText) return;
      if (!clientDisconnected && !res.writableEnded) {
        res.write(chunkText);
      }
      sseLineBuffer += chunkText;
      const lines = sseLineBuffer.split('\n');
      sseLineBuffer = lines.pop() ?? '';
      const parsed = extractSseData(lines);
      fullAssistantResponse += parsed.text;
      if (parsed.error) upstreamStreamError = parsed.error;
      if (parsed.done) upstreamStreamCompleted = true;
      if (parsed.citations) assistantMetadata.citations = parsed.citations;
      Object.assign(assistantMetadata, parsed.metadata);
    };

    consumeChunkText(activeStream.initialChunkText);

    const { reader, decoder } = activeStream;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      consumeChunkText(decoder.decode(value, { stream: true }));
    }

    if (sseLineBuffer) {
      const parsed = extractSseData([sseLineBuffer]);
      fullAssistantResponse += parsed.text;
      if (parsed.error) upstreamStreamError = parsed.error;
      if (parsed.done) upstreamStreamCompleted = true;
      if (parsed.citations) assistantMetadata.citations = parsed.citations;
      Object.assign(assistantMetadata, parsed.metadata);
    }

    if (!upstreamStreamCompleted && !upstreamStreamError) {
      upstreamStreamError = 'Response stream ended before Friday completed the answer.';
      if (!res.writableEnded) {
        const payload = JSON.stringify({
          event: 'error',
          errorCode: 'AI_STREAM_INTERRUPTED',
          message: upstreamStreamError
        });
        res.write(`event: error\ndata: ${payload}\n\n`);
      }
    }

    // 6. Persist completed assistant message transactionally BEFORE closing SSE stream
    // so immediate follow-up fetches from the client see the committed assistant message.
    if (fullAssistantResponse.trim() && !upstreamStreamError) {
      await prisma.$transaction([
        prisma.message.create({
          data: {
            conversationId,
            role: 'assistant',
            content: fullAssistantResponse.trim(),
            metadata: Object.keys(assistantMetadata).length ? JSON.stringify(assistantMetadata) : null
          }
        }),
        prisma.conversation.update({
          where: { id: conversationId },
          data: { updatedAt: new Date() }
        })
      ]);
      if (!isPersistedRetry) {
        await extractMemoriesFromTurn({
          userId: req.user.id,
          conversationId,
          userMessage: content,
          model: assistantMetadata.model || effectiveModel,
          requestId: req.id || ''
        });
      }
    }

    if (!res.writableEnded) {
      res.end();
    }
  } catch (error) {
    if (clientDisconnected || abortController.signal.reason === 'client_disconnect') {
      if (!res.writableEnded) res.end();
      return;
    }

    if (res.headersSent) {
      logger.error({ err: error, requestId: req.id }, 'SSE stream/persistence error after headers sent');
      if (!res.writableEnded) {
        const payload = JSON.stringify({
          event: 'error',
          errorCode: error?.name === 'AbortError' ? 'AI_TIMEOUT' : 'AI_STREAM_INTERRUPTED',
          message: 'Response stream interrupted before completion.'
        });
        res.write(`event: error\ndata: ${payload}\n\n`);
        res.end();
      }
      return;
    }

    if (error?.name === 'AbortError') {
      return res.status(504).json({
        status: 'error',
        statusCode: 504,
        errorCode: 'AI_TIMEOUT',
        message: 'F.R.I.D.A.Y. AI Intelligence Service timed out'
      });
    }

    next(error);
  } finally {
    clearTimeout(timeoutHandle);
    res.off('close', handleClientClose);
  }
}

