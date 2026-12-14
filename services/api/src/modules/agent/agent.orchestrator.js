import crypto from 'crypto';
import { prisma } from '../../repositories/prisma.js';
import { config } from '../../config/index.js';
import { logger } from '../../utils/logger.js';
import { auditService } from '../audit/audit.service.js';
import { providerKeyService } from '../secrets/providerKey.service.js';
import { retrieveRelevantMemories } from '../memory/memory.service.js';
import { getRegisteredTool, listRegisteredTools } from '../integrations/toolRegistry.js';
import { invokeTool, resolveToolApproval } from '../integrations/invocationWorker.js';
import { evaluateToolPolicy } from '../integrations/policyGateway.js';

function getFridayAiUrl() {
  return process.env.FRIDAY_AI_SERVICE_URL || config.FRIDAY_AI_SERVICE_URL || 'http://127.0.0.1:8001';
}

const TEMPLATE_RE = /\{\{steps\.([a-z0-9_]+)(?:\.([a-zA-Z0-9_.]+))?\}\}/g;
const EXACT_TEMPLATE_RE = /^\{\{steps\.([a-z0-9_]+)(?:\.([a-zA-Z0-9_.]+))?\}\}$/;
const TERMINAL_TASK_STATUSES = new Set(['COMPLETED', 'CANCELLED']);
const RESUMABLE_TASK_STATUSES = new Set(['PENDING', 'PAUSED', 'AWAITING_APPROVAL', 'FAILED']);

function extractPath(rootObj, dotPath) {
  if (!dotPath) return rootObj;
  let current = rootObj;
  for (const part of dotPath.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined;
    current = current[part];
  }
  return current;
}

export function resolveParamTemplates(value, stepOutputsByKey) {
  if (typeof value === 'string') {
    const exactMatch = value.match(EXACT_TEMPLATE_RE);
    if (exactMatch) {
      const [, stepKey, dotPath] = exactMatch;
      const stepOut = stepOutputsByKey.get(stepKey);
      const resolved = extractPath(stepOut, dotPath || 'data');
      return resolved !== undefined ? resolved : value;
    }
    return value.replace(TEMPLATE_RE, (full, stepKey, dotPath) => {
      const stepOut = stepOutputsByKey.get(stepKey);
      const resolved = extractPath(stepOut, dotPath || 'data');
      if (resolved === undefined) return full;
      return typeof resolved === 'string' ? resolved : JSON.stringify(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveParamTemplates(item, stepOutputsByKey));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const resolved = resolveParamTemplates(v, stepOutputsByKey);
      // Coerce templated section body objects into readable string cleanly
      if (k === 'body' && resolved && typeof resolved === 'object') {
        out[k] = JSON.stringify(resolved);
      } else {
        out[k] = resolved;
      }
    }
    return out;
  }
  return value;
}

async function resolveAiCandidateModels(userId, preferredModel = null) {
  const candidates = [];
  if (preferredModel) candidates.push(preferredModel);

  try {
    const resp = await fetch(`${getFridayAiUrl()}/v1/chat/models`, {
      headers: {
        'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
        'X-User-Id': userId,
        'X-Request-Id': ''
      },
      signal: AbortSignal.timeout(5000)
    });
    const payload = await resp.json().catch(() => null);
    if (resp.ok && Array.isArray(payload?.data?.models)) {
      const seenProviders = new Set();
      for (const m of payload.data.models) {
        if (m.id && !candidates.includes(m.id)) {
          if (m.is_default_for_provider || !seenProviders.has(m.provider)) {
            candidates.push(m.id);
            seenProviders.add(m.provider);
          }
        }
      }
    }
  } catch {
    // Fallback list handled below
  }

  for (const fallback of ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gpt-4o']) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }
  return candidates;
}

function inferProvider(modelId) {
  const m = String(modelId || '').toLowerCase();
  if (m.includes('gemini') || m.includes('google')) return 'gemini';
  if (m.includes('claude') || m.includes('anthropic')) return 'anthropic';
  return 'openai';
}

async function callPythonAgentEndpoint({ path, userId, requestId = '', body, preferredModel = null }) {
  const candidates = await resolveAiCandidateModels(userId, preferredModel);
  let lastError = null;

  for (const modelCandidate of candidates) {
    const prov = inferProvider(modelCandidate);
    let vaultKey = null;
    try {
      const resolved = await providerKeyService.resolveActiveKey({ userId, provider: prov });
      vaultKey = resolved?.key || null;
    } catch {
      vaultKey = null;
    }

    let resp;
    try {
      resp = await fetch(`${getFridayAiUrl()}${path}`, {
        method: 'POST',
        signal: AbortSignal.timeout(Math.max(config.AI_REQUEST_TIMEOUT_MS || 45000, 60000)),
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
          'X-User-Id': userId,
          'X-Request-Id': requestId || '',
          ...(vaultKey ? { 'X-Provider-Api-Key': vaultKey } : {})
        },
        body: JSON.stringify({ ...body, model: modelCandidate })
      });
    } catch (err) {
      const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError';
      lastError = new Error(isTimeout ? 'Agent intelligence service timed out.' : 'Agent intelligence service unreachable.');
      lastError.statusCode = isTimeout ? 504 : 503;
      lastError.errorCode = isTimeout ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE';
      continue;
    }

    const payload = await resp.json().catch(() => null);
    if (resp.ok && payload?.data) {
      return payload.data;
    }

    const code = payload?.errorCode || 'AI_AGENT_ERROR';
    const err = new Error(payload?.message || 'Agent AI request failed.');
    err.statusCode = resp.status || 502;
    err.errorCode = code;

    if (code === 'PROVIDER_AUTH_FAILED' && vaultKey) {
      throw err;
    }
    if (['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'PROVIDER_RATE_LIMITED', 'PROVIDER_NOT_CONFIGURED'].includes(code)) {
      lastError = err;
      continue;
    }
    throw err;
  }

  throw lastError || Object.assign(new Error('No configured AI provider available for task orchestration.'), {
    statusCode: 503,
    errorCode: 'PROVIDER_UNAVAILABLE'
  });
}

async function findMatchingConnectionId(userId, requiredScopes = []) {
  if (!requiredScopes || requiredScopes.length === 0) return null;
  const connections = await prisma.integrationConnection.findMany({
    where: { userId, status: 'ACTIVE' },
    orderBy: { updatedAt: 'desc' }
  });
  for (const conn of connections) {
    const granted = new Set(String(conn.scopes || '').split(/\s+/).filter(Boolean));
    if (requiredScopes.every((s) => granted.has(s))) {
      return conn.id;
    }
  }
  return null;
}

function serializeTask(task) {
  if (!task) return null;
  let plan = null;
  let clarifications = null;
  let metadata = null;
  try { plan = task.planJson ? JSON.parse(task.planJson) : null; } catch { plan = null; }
  try { clarifications = task.clarificationJson ? JSON.parse(task.clarificationJson) : null; } catch { clarifications = null; }
  try { metadata = task.metadata ? JSON.parse(task.metadata) : null; } catch { metadata = null; }

  return {
    id: task.id,
    userId: task.userId,
    conversationId: task.conversationId,
    objective: task.objective,
    goalSummary: task.goalSummary,
    status: task.status,
    plan,
    clarifications,
    currentStepIndex: task.currentStepIndex,
    maxSteps: task.maxSteps,
    maxDurationMs: task.maxDurationMs,
    stepCount: task.stepCount,
    errorMessage: task.errorMessage,
    resultSummary: task.resultSummary,
    metadata,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    steps: (task.steps || []).map((s) => {
      let dependsOn = [];
      let input = {};
      let output = null;
      try { dependsOn = s.dependsOnJson ? JSON.parse(s.dependsOnJson) : []; } catch { dependsOn = []; }
      try { input = s.inputJson ? JSON.parse(s.inputJson) : {}; } catch { input = {}; }
      try { output = s.outputJson ? JSON.parse(s.outputJson) : null; } catch { output = null; }
      return {
        id: s.id,
        taskId: s.taskId,
        stepKey: s.stepKey,
        stepOrder: s.stepOrder,
        title: s.title,
        description: s.description,
        stepType: s.stepType,
        toolId: s.toolId,
        riskTier: s.riskTier,
        dependsOn,
        input,
        output,
        status: s.status,
        attemptCount: s.attemptCount,
        maxAttempts: s.maxAttempts,
        invocationId: s.invocationId,
        approvalId: s.approvalId,
        errorMessage: s.errorMessage,
        startedAt: s.startedAt,
        completedAt: s.completedAt,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt
      };
    })
  };
}

export async function createAndPlanTask({
  user,
  objective,
  conversationId = null,
  model = null,
  maxSteps = 12,
  maxDurationMs = 300000,
  autoExecute = false,
  clarifications = null,
  requestId = '',
  ip = null
}) {
  if (conversationId) {
    const conv = await prisma.conversation.findFirst({ where: { id: conversationId, userId: user.id } });
    if (!conv) {
      const err = new Error('Conversation not found');
      err.statusCode = 404;
      err.errorCode = 'CONVERSATION_NOT_FOUND';
      throw err;
    }
  }

  const initialTask = await prisma.agentTask.create({
    data: {
      userId: user.id,
      conversationId: conversationId || null,
      objective: String(objective).trim(),
      status: 'PLANNING',
      maxSteps: Math.min(12, Math.max(1, Number(maxSteps || 12))),
      maxDurationMs: Math.min(600000, Math.max(10000, Number(maxDurationMs || 300000)))
    }
  });

  await auditService.logEvent({
    action: 'TASK_CREATED',
    userId: user.id,
    resourceType: 'AGENT_TASK',
    resourceId: initialTask.id,
    details: { objective: initialTask.objective.slice(0, 200), autoExecute },
    ip
  });

  try {
    const [memories, knowledgeBases, connections] = await Promise.all([
      retrieveRelevantMemories({ userId: user.id, query: objective, limit: 8, requestId }),
      prisma.knowledgeBase.findMany({
        where: { userId: user.id },
        select: { id: true, name: true, description: true, _count: { select: { documents: true, chunks: true } } },
        take: 15
      }),
      prisma.integrationConnection.findMany({
        where: { userId: user.id, status: 'ACTIVE' },
        select: { provider: true, displayName: true, scopes: true }
      })
    ]);

    const toolCatalog = listRegisteredTools();
    const planned = await callPythonAgentEndpoint({
      path: '/v1/agent/plan',
      userId: user.id,
      requestId,
      preferredModel: model,
      body: {
        objective,
        tool_catalog: toolCatalog,
        connected_providers: connections.map((c) => ({
          provider: c.provider,
          displayName: c.displayName,
          scopes: String(c.scopes || '').split(/\s+/).filter(Boolean)
        })),
        memories,
        knowledge_summary: knowledgeBases.map((kb) => ({
          id: kb.id,
          name: kb.name,
          description: kb.description,
          documentCount: kb._count.documents,
          chunkCount: kb._count.chunks
        })),
        ...(clarifications ? { clarifications } : {})
      }
    });

    const plan = planned.plan || {};
    const steps = Array.isArray(plan.steps) ? plan.steps.slice(0, initialTask.maxSteps) : [];
    const needsClarification = Boolean(plan.needs_clarification);

    const updatedTask = await prisma.$transaction(async (tx) => {
      await tx.agentTaskStep.deleteMany({ where: { taskId: initialTask.id } });
      for (let idx = 0; idx < steps.length; idx += 1) {
        const s = steps[idx];
        const registered = s.tool_id ? getRegisteredTool(s.tool_id) : null;
        const authoritativeRiskTier = registered
          ? (registered.riskTier || (registered.riskClass === 'WRITE' ? 'SENSITIVE' : 'READ_ONLY'))
          : 'READ_ONLY';

        await tx.agentTaskStep.create({
          data: {
            taskId: initialTask.id,
            stepKey: s.step_key,
            stepOrder: idx,
            title: s.title,
            description: s.description || '',
            stepType: s.step_type || 'TOOL',
            toolId: s.tool_id || null,
            riskTier: authoritativeRiskTier,
            dependsOnJson: JSON.stringify(s.depends_on || []),
            inputJson: JSON.stringify(s.params || {}),
            status: 'PENDING',
            maxAttempts: authoritativeRiskTier === 'READ_ONLY' ? 2 : 1
          }
        });
      }

      return tx.agentTask.update({
        where: { id: initialTask.id },
        data: {
          goalSummary: plan.goal_summary || initialTask.objective.slice(0, 200),
          status: needsClarification ? 'PAUSED' : 'PENDING',
          planJson: JSON.stringify(plan),
          clarificationJson: needsClarification
            ? JSON.stringify({ questions: plan.clarification_questions || [], answers: clarifications || {} })
            : null,
          stepCount: steps.length,
          metadata: JSON.stringify({
            plannerModel: planned.planner_model || null,
            isMockPlanner: Boolean(planned.is_mock)
          })
        },
        include: { steps: { orderBy: { stepOrder: 'asc' } } }
      });
    });

    await auditService.logEvent({
      action: 'TASK_PLANNED',
      userId: user.id,
      resourceType: 'AGENT_TASK',
      resourceId: initialTask.id,
      details: {
        stepCount: steps.length,
        needsClarification,
        plannerModel: planned.planner_model
      },
      ip
    });

    if (autoExecute && !needsClarification && steps.length > 0) {
      return executeTask({ user, taskId: initialTask.id, model, requestId, ip });
    }

    return serializeTask(updatedTask);
  } catch (err) {
    await prisma.agentTask.update({
      where: { id: initialTask.id },
      data: { status: 'FAILED', errorMessage: err?.message || 'Task planning failed.' }
    }).catch(() => {});

    await auditService.logEvent({
      action: 'TASK_PLAN_FAILED',
      userId: user.id,
      resourceType: 'AGENT_TASK',
      resourceId: initialTask.id,
      status: 'FAILURE',
      details: { errorCode: err?.errorCode, message: err?.message },
      ip
    });
    throw err;
  }
}

export async function clarifyAndReplanTask({
  user,
  taskId,
  answers,
  model = null,
  autoExecute = false,
  requestId = '',
  ip = null
}) {
  const existing = await prisma.agentTask.findFirst({ where: { id: taskId, userId: user.id } });
  if (!existing) {
    const err = new Error('Task not found');
    err.statusCode = 404;
    err.errorCode = 'TASK_NOT_FOUND';
    throw err;
  }
  if (TERMINAL_TASK_STATUSES.has(existing.status)) {
    const err = new Error(`Cannot clarify a task with status ${existing.status}`);
    err.statusCode = 400;
    err.errorCode = 'TASK_INVALID_STATE';
    throw err;
  }

  let existingClar = {};
  try { existingClar = existing.clarificationJson ? JSON.parse(existing.clarificationJson) : {}; } catch { existingClar = {}; }
  const mergedAnswers = { ...(existingClar.answers || {}), ...(answers || {}) };

  const enrichedObjective = `${existing.objective}\nClarifications provided: ${JSON.stringify(mergedAnswers)}`;
  const [memories, knowledgeBases, connections] = await Promise.all([
    retrieveRelevantMemories({ userId: user.id, query: enrichedObjective, limit: 8, requestId }),
    prisma.knowledgeBase.findMany({
      where: { userId: user.id },
      select: { id: true, name: true, description: true, _count: { select: { documents: true, chunks: true } } },
      take: 15
    }),
    prisma.integrationConnection.findMany({
      where: { userId: user.id, status: 'ACTIVE' },
      select: { provider: true, displayName: true, scopes: true }
    })
  ]);

  const planned = await callPythonAgentEndpoint({
    path: '/v1/agent/plan',
    userId: user.id,
    requestId,
    preferredModel: model,
    body: {
      objective: enrichedObjective,
      tool_catalog: listRegisteredTools(),
      connected_providers: connections.map((c) => ({
        provider: c.provider,
        displayName: c.displayName,
        scopes: String(c.scopes || '').split(/\s+/).filter(Boolean)
      })),
      memories,
      knowledge_summary: knowledgeBases.map((kb) => ({
        id: kb.id,
        name: kb.name,
        description: kb.description,
        documentCount: kb._count.documents,
        chunkCount: kb._count.chunks
      })),
      clarifications: mergedAnswers
    }
  });

  const plan = planned.plan || {};
  const steps = Array.isArray(plan.steps) ? plan.steps.slice(0, existing.maxSteps) : [];
  const needsClarification = Boolean(plan.needs_clarification);

  const updated = await prisma.$transaction(async (tx) => {
    await tx.toolApproval.updateMany({
      where: { taskId: existing.id, status: 'PENDING' },
      data: {
        status: 'DENIED',
        decisionReason: 'Task replanned via clarification; stale approval invalidated',
        resolvedAt: new Date()
      }
    });
    await tx.agentTaskStep.deleteMany({ where: { taskId: existing.id } });
    for (let idx = 0; idx < steps.length; idx += 1) {
      const s = steps[idx];
      const registered = s.tool_id ? getRegisteredTool(s.tool_id) : null;
      const authoritativeRiskTier = registered
        ? (registered.riskTier || (registered.riskClass === 'WRITE' ? 'SENSITIVE' : 'READ_ONLY'))
        : 'READ_ONLY';

      await tx.agentTaskStep.create({
        data: {
          taskId: existing.id,
          stepKey: s.step_key,
          stepOrder: idx,
          title: s.title,
          description: s.description || '',
          stepType: s.step_type || 'TOOL',
          toolId: s.tool_id || null,
          riskTier: authoritativeRiskTier,
          dependsOnJson: JSON.stringify(s.depends_on || []),
          inputJson: JSON.stringify(s.params || {}),
          status: 'PENDING',
          maxAttempts: authoritativeRiskTier === 'READ_ONLY' ? 2 : 1
        }
      });
    }

    return tx.agentTask.update({
      where: { id: existing.id },
      data: {
        goalSummary: plan.goal_summary || existing.goalSummary,
        status: needsClarification ? 'PAUSED' : 'PENDING',
        planJson: JSON.stringify(plan),
        clarificationJson: JSON.stringify({
          questions: plan.clarification_questions || [],
          answers: mergedAnswers
        }),
        stepCount: steps.length,
        currentStepIndex: 0,
        errorMessage: null
      },
      include: { steps: { orderBy: { stepOrder: 'asc' } } }
    });
  });

  if (autoExecute && !needsClarification && steps.length > 0) {
    return executeTask({ user, taskId: existing.id, model, requestId, ip });
  }
  return serializeTask(updated);
}

export async function executeTask({ user, taskId, model = null, requestId = '', ip = null }) {
  const task = await prisma.agentTask.findFirst({
    where: { id: taskId, userId: user.id },
    include: { steps: { orderBy: { stepOrder: 'asc' } } }
  });
  if (!task) {
    const err = new Error('Task not found');
    err.statusCode = 404;
    err.errorCode = 'TASK_NOT_FOUND';
    throw err;
  }

  if (task.status === 'CANCELLED') {
    const err = new Error('Cancelled tasks cannot be executed');
    err.statusCode = 400;
    err.errorCode = 'TASK_CANCELLED';
    throw err;
  }

  if (task.status === 'COMPLETED') {
    return serializeTask(task);
  }

  if (task.status === 'PLANNING') {
    const err = new Error('Task is still planning');
    err.statusCode = 409;
    err.errorCode = 'TASK_PLANNING';
    throw err;
  }

  // Atomic transition to RUNNING to avoid duplicate concurrent orchestrator runs
  const claim = await prisma.agentTask.updateMany({
    where: {
      id: task.id,
      userId: user.id,
      status: { in: ['PENDING', 'PAUSED', 'AWAITING_APPROVAL', 'FAILED'] }
    },
    data: {
      status: 'RUNNING',
      errorMessage: null,
      startedAt: task.startedAt || new Date()
    }
  });
  if (!claim.count) {
    const latest = await prisma.agentTask.findFirst({
      where: { id: task.id, userId: user.id },
      include: { steps: { orderBy: { stepOrder: 'asc' } } }
    });
    return serializeTask(latest);
  }

  const startedAtMs = Date.now();
  const maxDurationMs = task.maxDurationMs || 300000;
  const maxSteps = Math.min(20, Math.max(1, task.maxSteps || 12));

  await auditService.logEvent({
    action: 'TASK_EXECUTION_STARTED',
    userId: user.id,
    resourceType: 'AGENT_TASK',
    resourceId: task.id,
    details: { previousStatus: task.status, stepCount: task.steps.length },
    ip
  });

  // Build initial step outputs map for completed steps (enables interrupted/paused workflow resume)
  const stepOutputsByKey = new Map();
  for (const s of task.steps) {
    if (s.status === 'COMPLETED' && s.outputJson) {
      try {
        stepOutputsByKey.set(s.stepKey, JSON.parse(s.outputJson));
      } catch {
        // ignore invalid stored output
      }
    }
  }

  const visitedStepIds = new Set();
  let stepsExecutedThisRun = 0;

  for (let idx = 0; idx < task.steps.length; idx += 1) {
    // Re-read current DB task state to respect asynchronous pause or cancellation signals
    const freshTask = await prisma.agentTask.findUnique({
      where: { id: task.id },
      select: { status: true }
    });
    if (!freshTask || freshTask.status === 'CANCELLED' || freshTask.status === 'PAUSED') {
      const snapshot = await prisma.agentTask.findFirst({
        where: { id: task.id, userId: user.id },
        include: { steps: { orderBy: { stepOrder: 'asc' } } }
      });
      return serializeTask(snapshot);
    }

    const step = await prisma.agentTaskStep.findUnique({ where: { id: task.steps[idx].id } });
    if (!step) continue;

    if (step.status === 'COMPLETED' || step.status === 'SKIPPED') {
      continue;
    }

    if (visitedStepIds.has(step.id) || stepsExecutedThisRun >= maxSteps) {
      await prisma.agentTask.update({
        where: { id: task.id },
        data: { status: 'FAILED', errorMessage: `Execution step guard limit exceeded (maxSteps=${maxSteps}).` }
      });
      break;
    }
    visitedStepIds.add(step.id);

    if (Date.now() - startedAtMs > maxDurationMs) {
      await prisma.agentTaskStep.update({
        where: { id: step.id },
        data: { status: 'PAUSED', errorMessage: 'Task paused after reaching max execution duration.' }
      });
      await prisma.agentTask.update({
        where: { id: task.id },
        data: { status: 'PAUSED', errorMessage: 'Max task duration reached; resume to continue.' }
      });
      const pausedSnapshot = await prisma.agentTask.findFirst({
        where: { id: task.id, userId: user.id },
        include: { steps: { orderBy: { stepOrder: 'asc' } } }
      });
      return serializeTask(pausedSnapshot);
    }

    // Verify dependencies
    let dependsOn = [];
    try { dependsOn = step.dependsOnJson ? JSON.parse(step.dependsOnJson) : []; } catch { dependsOn = []; }
    if (dependsOn.length > 0) {
      const depRows = await prisma.agentTaskStep.findMany({
        where: { taskId: task.id, stepKey: { in: dependsOn } }
      });
      const failedDep = depRows.find((d) => ['FAILED', 'CANCELLED'].includes(d.status));
      if (failedDep) {
        const msg = `Blocked by dependency step '${failedDep.stepKey}' (${failedDep.status}).`;
        await prisma.agentTaskStep.update({
          where: { id: step.id },
          data: { status: 'FAILED', errorMessage: msg }
        });
        await prisma.agentTask.update({
          where: { id: task.id },
          data: { status: 'FAILED', errorMessage: msg }
        });
        const failSnapshot = await prisma.agentTask.findFirst({
          where: { id: task.id, userId: user.id },
          include: { steps: { orderBy: { stepOrder: 'asc' } } }
        });
        return serializeTask(failSnapshot);
      }
      const unready = depRows.find((d) => d.status !== 'COMPLETED');
      if (unready) {
        const msg = `Dependency step '${unready.stepKey}' is not completed (${unready.status}).`;
        await prisma.agentTaskStep.update({
          where: { id: step.id },
          data: { status: 'FAILED', errorMessage: msg }
        });
        await prisma.agentTask.update({
          where: { id: task.id },
          data: { status: 'FAILED', errorMessage: msg }
        });
        const unreadySnap = await prisma.agentTask.findFirst({
          where: { id: task.id, userId: user.id },
          include: { steps: { orderBy: { stepOrder: 'asc' } } }
        });
        return serializeTask(unreadySnap);
      }
    }

    // Parse & resolve parameter templates safely
    let rawParams = {};
    try { rawParams = step.inputJson ? JSON.parse(step.inputJson) : {}; } catch { rawParams = {}; }
    const resolvedParams = resolveParamTemplates(rawParams, stepOutputsByKey);

    const nextAttempt = (step.attemptCount || 0) + 1;
    const effectiveApprovalId = step.status === 'FAILED' ? null : (step.approvalId || null);
    const stepIdempotencyKey = step.status === 'FAILED'
      ? `task:${task.id}:step:${step.stepKey}:retry:${nextAttempt}:${crypto.randomBytes(4).toString('hex')}`
      : (step.idempotencyKey || `task:${task.id}:step:${step.stepKey}:a${nextAttempt}`);

    await prisma.agentTaskStep.update({
      where: { id: step.id },
      data: {
        status: 'RUNNING',
        attemptCount: nextAttempt,
        approvalId: effectiveApprovalId,
        idempotencyKey: stepIdempotencyKey,
        startedAt: step.startedAt || new Date(),
        errorMessage: null
      }
    });
    await prisma.agentTask.update({
      where: { id: task.id },
      data: { currentStepIndex: idx }
    });

    stepsExecutedThisRun += 1;

    try {
      let stepResultPayload = null;

      if (step.stepType === 'TOOL' && step.toolId) {
        const registeredTool = getRegisteredTool(step.toolId);
        if (!registeredTool) {
          throw Object.assign(new Error(`Tool '${step.toolId}' is not registered`), {
            statusCode: 404,
            errorCode: 'TOOL_NOT_FOUND'
          });
        }

        const connectionId = await findMatchingConnectionId(user.id, registeredTool.requiredScopes || []);
        const execOutcome = await invokeTool({
          user,
          toolId: step.toolId,
          params: resolvedParams,
          connectionId,
          conversationId: task.conversationId,
          taskId: task.id,
          taskStepId: step.id,
          idempotencyKey: stepIdempotencyKey,
          approvalId: effectiveApprovalId,
          maxReadRetries: registeredTool.riskTier === 'READ_ONLY' ? Math.max(0, (step.maxAttempts || 2) - 1) : 0
        });

        if (execOutcome.status === 'PENDING_APPROVAL') {
          await prisma.agentTaskStep.update({
            where: { id: step.id },
            data: {
              status: 'AWAITING_APPROVAL',
              invocationId: execOutcome.invocationId,
              approvalId: execOutcome.approvalId,
              inputJson: JSON.stringify(resolvedParams)
            }
          });
          await prisma.agentTask.update({
            where: { id: task.id },
            data: { status: 'AWAITING_APPROVAL', currentStepIndex: idx }
          });
          await auditService.logEvent({
            action: 'TASK_AWAITING_APPROVAL',
            userId: user.id,
            resourceType: 'AGENT_TASK',
            resourceId: task.id,
            details: {
              stepKey: step.stepKey,
              toolId: step.toolId,
              riskTier: execOutcome.riskTier,
              approvalId: execOutcome.approvalId
            },
            ip
          });
          const awaitingSnapshot = await prisma.agentTask.findFirst({
            where: { id: task.id, userId: user.id },
            include: { steps: { orderBy: { stepOrder: 'asc' } } }
          });
          return serializeTask(awaitingSnapshot);
        }

        if (execOutcome.status !== 'COMPLETED') {
          const replayErr = new Error(
            execOutcome.error || `Tool invocation did not complete (status: ${execOutcome.status}).`
          );
          replayErr.statusCode = execOutcome.status === 'DENIED' ? 403 : 502;
          replayErr.errorCode = execOutcome.status === 'DENIED' ? 'APPROVAL_NOT_GRANTED' : 'TOOL_EXECUTION_FAILED';
          throw replayErr;
        }

        stepResultPayload = execOutcome.result;
        await prisma.agentTaskStep.update({
          where: { id: step.id },
          data: {
            invocationId: execOutcome.invocationId || step.invocationId,
            outputJson: JSON.stringify(stepResultPayload),
            status: 'COMPLETED',
            completedAt: new Date()
          }
        });
      } else {
        // Non-tool REASONING / RAG_SYNTHESIS / REPORT step runs bounded Python intelligence
        const priorOutputs = [...stepOutputsByKey.entries()].map(([k, v]) => ({
          step_key: k,
          status: 'COMPLETED',
          output: v
        }));
        const synth = await callPythonAgentEndpoint({
          path: '/v1/agent/synthesize',
          userId: user.id,
          requestId,
          preferredModel: model,
          body: {
            objective: `${step.title}: ${step.description || task.objective}`,
            goal_summary: task.goalSummary || task.objective,
            step_outputs: priorOutputs,
            memories: []
          }
        });
        stepResultPayload = { data: { summary: synth.summary, model: synth.model } };
        await prisma.agentTaskStep.update({
          where: { id: step.id },
          data: {
            outputJson: JSON.stringify(stepResultPayload),
            status: 'COMPLETED',
            completedAt: new Date()
          }
        });
      }

      stepOutputsByKey.set(step.stepKey, stepResultPayload);
      await auditService.logEvent({
        action: 'TASK_STEP_COMPLETED',
        userId: user.id,
        resourceType: 'AGENT_TASK',
        resourceId: task.id,
        details: { stepKey: step.stepKey, toolId: step.toolId || step.stepType },
        ip
      });
    } catch (stepErr) {
      const errMsg = stepErr?.message || 'Task step execution failed.';
      await prisma.agentTaskStep.update({
        where: { id: step.id },
        data: {
          status: 'FAILED',
          errorMessage: errMsg,
          completedAt: new Date()
        }
      });
      await prisma.agentTask.update({
        where: { id: task.id },
        data: {
          status: 'FAILED',
          errorMessage: `Step '${step.title}' failed: ${errMsg}`,
          currentStepIndex: idx
        }
      });
      await auditService.logEvent({
        action: 'TASK_FAILED',
        userId: user.id,
        resourceType: 'AGENT_TASK',
        resourceId: task.id,
        status: 'FAILURE',
        details: { stepKey: step.stepKey, errorCode: stepErr?.errorCode, message: errMsg },
        ip
      });
      const failedSnapshot = await prisma.agentTask.findFirst({
        where: { id: task.id, userId: user.id },
        include: { steps: { orderBy: { stepOrder: 'asc' } } }
      });
      return serializeTask(failedSnapshot);
    }
  }

  // Synthesize final grounded summary across all completed steps
  const finalSteps = await prisma.agentTaskStep.findMany({
    where: { taskId: task.id },
    orderBy: { stepOrder: 'asc' }
  });
  const synthesisInputs = finalSteps.map((s) => {
    let parsedOut = null;
    try { parsedOut = s.outputJson ? JSON.parse(s.outputJson) : null; } catch { parsedOut = null; }
    return {
      step_key: s.stepKey,
      title: s.title,
      step_type: s.stepType,
      tool_id: s.toolId,
      status: s.status,
      output: parsedOut,
      error: s.errorMessage
    };
  });

  let finalSummaryText = `Completed ${finalSteps.length} task step(s).`;
  try {
    const memories = await retrieveRelevantMemories({ userId: user.id, query: task.objective, limit: 6, requestId });
    const synthesized = await callPythonAgentEndpoint({
      path: '/v1/agent/synthesize',
      userId: user.id,
      requestId,
      preferredModel: model,
      body: {
        objective: task.objective,
        goal_summary: task.goalSummary || task.objective,
        step_outputs: synthesisInputs,
        memories
      }
    });
    if (synthesized?.summary) {
      finalSummaryText = synthesized.summary;
    }
  } catch (synthErr) {
    logger.warn({ err: synthErr?.message, taskId: task.id }, 'Final synthesis fallback to deterministic summary');
  }

  const completedTask = await prisma.agentTask.update({
    where: { id: task.id },
    data: {
      status: 'COMPLETED',
      resultSummary: finalSummaryText,
      completedAt: new Date(),
      currentStepIndex: Math.max(0, finalSteps.length - 1)
    },
    include: { steps: { orderBy: { stepOrder: 'asc' } } }
  });

  await auditService.logEvent({
    action: 'TASK_COMPLETED',
    userId: user.id,
    resourceType: 'AGENT_TASK',
    resourceId: task.id,
    details: { stepCount: finalSteps.length },
    ip
  });

  return serializeTask(completedTask);
}

export async function listUserTasks({ userId, status = null, limit = 25 }) {
  const rows = await prisma.agentTask.findMany({
    where: {
      userId,
      ...(status ? { status } : {})
    },
    orderBy: { createdAt: 'desc' },
    take: Math.min(50, Math.max(1, Number(limit || 25))),
    include: { steps: { orderBy: { stepOrder: 'asc' } } }
  });
  return rows.map(serializeTask);
}

export async function getUserTask({ userId, taskId }) {
  const row = await prisma.agentTask.findFirst({
    where: { id: taskId, userId },
    include: { steps: { orderBy: { stepOrder: 'asc' } } }
  });
  return serializeTask(row);
}

export async function pauseTask({ user, taskId, ip = null }) {
  const task = await prisma.agentTask.findFirst({ where: { id: taskId, userId: user.id } });
  if (!task) {
    const err = new Error('Task not found');
    err.statusCode = 404;
    err.errorCode = 'TASK_NOT_FOUND';
    throw err;
  }
  if (TERMINAL_TASK_STATUSES.has(task.status)) {
    const err = new Error(`Cannot pause task in status ${task.status}`);
    err.statusCode = 400;
    err.errorCode = 'TASK_INVALID_STATE';
    throw err;
  }
  const updated = await prisma.agentTask.update({
    where: { id: task.id },
    data: { status: 'PAUSED' },
    include: { steps: { orderBy: { stepOrder: 'asc' } } }
  });
  await auditService.logEvent({
    action: 'TASK_PAUSED',
    userId: user.id,
    resourceType: 'AGENT_TASK',
    resourceId: task.id,
    details: { previousStatus: task.status },
    ip
  });
  return serializeTask(updated);
}

export async function cancelTask({ user, taskId, ip = null }) {
  const task = await prisma.agentTask.findFirst({
    where: { id: taskId, userId: user.id },
    include: { steps: true }
  });
  if (!task) {
    const err = new Error('Task not found');
    err.statusCode = 404;
    err.errorCode = 'TASK_NOT_FOUND';
    throw err;
  }
  if (TERMINAL_TASK_STATUSES.has(task.status)) {
    return getUserTask({ userId: user.id, taskId: task.id });
  }

  const updated = await prisma.$transaction(async (tx) => {
    await tx.agentTaskStep.updateMany({
      where: { taskId: task.id, status: { in: ['PENDING', 'AWAITING_APPROVAL', 'RUNNING', 'PAUSED'] } },
      data: { status: 'CANCELLED', completedAt: new Date() }
    });
    await tx.toolApproval.updateMany({
      where: { taskId: task.id, status: 'PENDING' },
      data: { status: 'DENIED', decisionReason: 'Parent task cancelled by user', resolvedAt: new Date() }
    });
    return tx.agentTask.update({
      where: { id: task.id },
      data: { status: 'CANCELLED', completedAt: new Date() },
      include: { steps: { orderBy: { stepOrder: 'asc' } } }
    });
  });

  await auditService.logEvent({
    action: 'TASK_CANCELLED',
    userId: user.id,
    resourceType: 'AGENT_TASK',
    resourceId: task.id,
    details: { previousStatus: task.status },
    ip
  });
  return serializeTask(updated);
}

export async function resolveTaskStepApproval({
  user,
  taskId,
  stepId,
  decision,
  reason = null,
  autoResume = true,
  requestId = '',
  ip = null
}) {
  const step = await prisma.agentTaskStep.findFirst({
    where: { id: stepId, taskId, task: { userId: user.id } },
    include: { task: true }
  });
  if (!step || !step.approvalId) {
    const err = new Error('Pending approval not found for this task step');
    err.statusCode = 404;
    err.errorCode = 'APPROVAL_NOT_FOUND';
    throw err;
  }

  // Only explicit human action resolves ToolApproval
  await resolveToolApproval({
    approvalId: step.approvalId,
    userId: user.id,
    decision,
    decisionReason: reason
  });

  if (decision === 'DENIED') {
    const deniedTask = await prisma.$transaction(async (tx) => {
      await tx.agentTaskStep.update({
        where: { id: step.id },
        data: { status: 'CANCELLED', errorMessage: reason || 'Action denied by user', completedAt: new Date() }
      });
      await tx.agentTaskStep.updateMany({
        where: { taskId, status: 'PENDING' },
        data: { status: 'SKIPPED' }
      });
      return tx.agentTask.update({
        where: { id: taskId },
        data: { status: 'CANCELLED', errorMessage: `Step '${step.title}' was denied by user.`, completedAt: new Date() },
        include: { steps: { orderBy: { stepOrder: 'asc' } } }
      });
    });
    return serializeTask(deniedTask);
  }

  // Generate fresh idempotencyKey for executing the approved invocation
  const approvedIdemKey = `task:${taskId}:step:${step.stepKey}:approved:${crypto.randomBytes(6).toString('hex')}`;
  await prisma.agentTaskStep.update({
    where: { id: step.id },
    data: { idempotencyKey: approvedIdemKey }
  });

  if (autoResume) {
    return executeTask({ user, taskId, requestId, ip });
  }
  return getUserTask({ userId: user.id, taskId });
}

export async function retryFailedTaskStep({ user, taskId, stepId, requestId = '', ip = null }) {
  const step = await prisma.agentTaskStep.findFirst({
    where: { id: stepId, taskId, task: { userId: user.id } },
    include: { task: true }
  });
  if (!step) {
    const err = new Error('Task step not found');
    err.statusCode = 404;
    err.errorCode = 'STEP_NOT_FOUND';
    throw err;
  }
  if (step.status !== 'FAILED') {
    const err = new Error(`Only FAILED steps can be retried (current: ${step.status})`);
    err.statusCode = 400;
    err.errorCode = 'STEP_NOT_RETRYABLE';
    throw err;
  }

  const nextAttempt = (step.attemptCount || 0) + 1;
  const freshKey = `task:${taskId}:step:${step.stepKey}:retry:${nextAttempt}:${crypto.randomBytes(4).toString('hex')}`;

  await prisma.$transaction(async (tx) => {
    await tx.agentTaskStep.update({
      where: { id: step.id },
      data: {
        status: 'PENDING',
        errorMessage: null,
        approvalId: null,
        idempotencyKey: freshKey
      }
    });
    // Reset downstream steps blocked by this failure
    await tx.agentTaskStep.updateMany({
      where: { taskId, stepOrder: { gt: step.stepOrder }, status: { in: ['FAILED', 'SKIPPED'] } },
      data: { status: 'PENDING', errorMessage: null }
    });
    await tx.agentTask.update({
      where: { id: taskId },
      data: { status: 'PENDING', errorMessage: null }
    });
  });

  await auditService.logEvent({
    action: 'TASK_STEP_RETRY_REQUESTED',
    userId: user.id,
    resourceType: 'AGENT_TASK',
    resourceId: taskId,
    details: { stepKey: step.stepKey, attempt: nextAttempt },
    ip
  });

  return executeTask({ user, taskId, requestId, ip });
}

export async function modifyTaskStepInput({ user, taskId, stepId, params, ip = null }) {
  const step = await prisma.agentTaskStep.findFirst({
    where: { id: stepId, taskId, task: { userId: user.id } },
    include: { task: true }
  });
  if (!step) {
    const err = new Error('Task step not found');
    err.statusCode = 404;
    err.errorCode = 'STEP_NOT_FOUND';
    throw err;
  }
  if (!['PENDING', 'PAUSED', 'AWAITING_APPROVAL', 'FAILED'].includes(step.status) || TERMINAL_TASK_STATUSES.has(step.task.status)) {
    const err = new Error(`Cannot modify step in status ${step.status}`);
    err.statusCode = 400;
    err.errorCode = 'STEP_NOT_MODIFIABLE';
    throw err;
  }

  // Validate new params strictly against registered tool schema (ignoring template placeholders if present)
  if (step.toolId) {
    const containsTemplate = JSON.stringify(params || {}).includes('{{steps.');
    if (!containsTemplate) {
      const registered = getRegisteredTool(step.toolId);
      const connectionId = await findMatchingConnectionId(user.id, registered?.requiredScopes || []);
      await evaluateToolPolicy({ user, toolId: step.toolId, params, connectionId });
    }
  }

  await prisma.$transaction(async (tx) => {
    if (step.approvalId) {
      await tx.toolApproval.updateMany({
        where: { id: step.approvalId, status: 'PENDING' },
        data: { status: 'DENIED', decisionReason: 'Step parameters modified; stale approval invalidated', resolvedAt: new Date() }
      });
    }
    await tx.agentTaskStep.update({
      where: { id: step.id },
      data: {
        inputJson: JSON.stringify(params || {}),
        approvalId: null,
        idempotencyKey: `task:${taskId}:step:${step.stepKey}:mod:${crypto.randomBytes(4).toString('hex')}`,
        status: 'PENDING',
        errorMessage: null
      }
    });
    if (step.task.status === 'AWAITING_APPROVAL' || step.task.status === 'FAILED') {
      await tx.agentTask.update({
        where: { id: taskId },
        data: { status: 'PAUSED', errorMessage: null }
      });
    }
  });

  await auditService.logEvent({
    action: 'TASK_STEP_MODIFIED',
    userId: user.id,
    resourceType: 'AGENT_TASK',
    resourceId: taskId,
    details: { stepKey: step.stepKey },
    ip
  });

  return getUserTask({ userId: user.id, taskId });
}
