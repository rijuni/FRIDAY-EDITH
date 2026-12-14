import { prisma } from '../../repositories/prisma.js';
import { evaluateToolPolicy, sanitizeToolOutput } from './policyGateway.js';
import { getValidAccessToken } from './integration.service.js';
import { auditService } from '../audit/audit.service.js';

const INVOCATION_TIMEOUT_MS = 30000;

function isTransientToolError(err) {
  const code = String(err?.errorCode || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === 'GOOGLE_NETWORK_ERROR' ||
    Number(err?.statusCode) >= 500 ||
    msg.includes('timed out') ||
    msg.includes('network') ||
    msg.includes('rate limit')
  );
}

/**
 * Executes a tool through policy enforcement, approval gates, single-use consumption, and idempotency control.
 */
export async function invokeTool({
  user,
  toolId,
  params = {},
  connectionId = null,
  conversationId = null,
  taskId = null,
  taskStepId = null,
  idempotencyKey,
  approvalId = null,
  maxReadRetries = 1
}) {
  if (!idempotencyKey) {
    const error = new Error('idempotencyKey is required for tool invocation');
    error.statusCode = 400;
    error.errorCode = 'IDEMPOTENCY_KEY_REQUIRED';
    throw error;
  }

  // 1. Idempotency Check (Acceptance Case 6-11)
  const existing = await prisma.toolInvocation.findUnique({
    where: { idempotencyKey }
  });

  if (existing) {
    if (existing.userId !== user.id) {
      const error = new Error('Idempotency key collision across different users');
      error.statusCode = 409;
      error.errorCode = 'IDEMPOTENCY_COLLISION';
      throw error;
    }
    return {
      invocationId: existing.id,
      status: existing.status,
      isReplay: true,
      result: existing.resultSummary ? JSON.parse(existing.resultSummary) : null,
      error: existing.errorMessage
    };
  }

  // 2. Policy Evaluation
  const policy = await evaluateToolPolicy({
    user,
    toolId,
    params,
    connectionId
  });

  // 3. Write / Sensitive Approval Verification (Acceptance Case 6-10 + single-use replay guard)
  if (policy.requiresApproval) {
    if (!approvalId) {
      const invocation = await prisma.toolInvocation.create({
        data: {
          userId: user.id,
          connectionId: connectionId || null,
          conversationId: conversationId || null,
          taskId: taskId || null,
          taskStepId: taskStepId || null,
          toolId,
          status: 'PENDING_APPROVAL',
          idempotencyKey,
          redactedInputSummary: JSON.stringify(params).slice(0, 500)
        }
      });

      const approval = await prisma.toolApproval.create({
        data: {
          invocationId: invocation.id,
          taskId: taskId || null,
          taskStepId: taskStepId || null,
          actionDigest: policy.actionDigest,
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 15 * 60 * 1000)
        }
      });

      return {
        invocationId: invocation.id,
        approvalId: approval.id,
        status: 'PENDING_APPROVAL',
        riskTier: policy.riskTier,
        requiresApproval: true,
        actionDigest: policy.actionDigest,
        message: 'This action requires explicit user confirmation before execution.'
      };
    }

    const approval = await prisma.toolApproval.findUnique({
      where: { id: approvalId },
      include: { invocation: true }
    });

    if (!approval || approval.invocation.userId !== user.id) {
      const error = new Error('Invalid or unauthorized approval ID');
      error.statusCode = 403;
      error.errorCode = 'APPROVAL_NOT_FOUND';
      throw error;
    }

    if (approval.actionDigest !== policy.actionDigest) {
      const error = new Error('Action parameters have been modified since approval (digest mismatch)');
      error.statusCode = 400;
      error.errorCode = 'ACTION_DIGEST_MISMATCH';
      throw error;
    }

    if (approval.status !== 'APPROVED' || !approval.approvedBy) {
      const error = new Error(`Action has not been approved by user (status: ${approval.status})`);
      error.statusCode = 403;
      error.errorCode = 'APPROVAL_NOT_GRANTED';
      throw error;
    }

    if (new Date() > approval.expiresAt) {
      const error = new Error('Approval has expired');
      error.statusCode = 400;
      error.errorCode = 'APPROVAL_EXPIRED';
      throw error;
    }

    if (approval.consumedAt) {
      const error = new Error('Approval has already been consumed and cannot be reused');
      error.statusCode = 409;
      error.errorCode = 'APPROVAL_ALREADY_CONSUMED';
      throw error;
    }

    // Consume single-use approval atomically before external side effects
    const consumeRes = await prisma.toolApproval.updateMany({
      where: { id: approval.id, status: 'APPROVED', consumedAt: null },
      data: { consumedAt: new Date() }
    });
    if (!consumeRes.count) {
      const error = new Error('Approval has already been consumed and cannot be reused');
      error.statusCode = 409;
      error.errorCode = 'APPROVAL_ALREADY_CONSUMED';
      throw error;
    }
  }

  // 4. Resolve access token if backed by connection
  let accessToken = null;
  if (connectionId) {
    accessToken = await getValidAccessToken({
      userId: user.id,
      connectionId
    });
  }

  // 5. Create invocation record
  const invocation = await prisma.toolInvocation.create({
    data: {
      userId: user.id,
      connectionId: connectionId || null,
      conversationId: conversationId || null,
      taskId: taskId || null,
      taskStepId: taskStepId || null,
      toolId,
      status: 'RUNNING',
      idempotencyKey,
      approvalId: approvalId || null,
      redactedInputSummary: JSON.stringify(params).slice(0, 500)
    }
  });

  // 6. Execute bounded tool with timeout (and transient retry strictly for READ_ONLY tools)
  const maxAttempts = policy.riskTier === 'READ_ONLY' ? Math.max(1, 1 + Number(maxReadRetries || 0)) : 1;
  let rawResult;
  let status = 'COMPLETED';
  let errorMessage = null;
  let attemptsUsed = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attemptsUsed = attempt;
    try {
      rawResult = await Promise.race([
        policy.tool.execute({ user, params, accessToken }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`Tool execution timed out after ${INVOCATION_TIMEOUT_MS}ms`)), INVOCATION_TIMEOUT_MS)
        )
      ]);
      status = 'COMPLETED';
      errorMessage = null;
      break;
    } catch (err) {
      status = 'FAILED';
      errorMessage = err.message || 'Tool execution encountered an unexpected error';
      if (attempt < maxAttempts && policy.riskTier === 'READ_ONLY' && isTransientToolError(err)) {
        await new Promise((res) => setTimeout(res, 150 * attempt));
        continue;
      }
      break;
    }
  }

  // Wrap output with anti-prompt-injection sanitization
  const sanitized = rawResult
    ? sanitizeToolOutput({
        toolId,
        result: rawResult,
        sourceLabel: policy.connection?.displayName || policy.tool.name
      })
    : null;

  const resultSummaryStr = sanitized ? JSON.stringify(sanitized) : null;

  // 7. Update invocation status in database
  await prisma.toolInvocation.update({
    where: { id: invocation.id },
    data: {
      status,
      resultSummary: resultSummaryStr ? resultSummaryStr.slice(0, 10000) : null,
      errorMessage
    }
  });

  // 8. Log audit trail
  await auditService.logEvent({
    action: 'TOOL_INVOKED',
    userId: user.id,
    resourceType: 'TOOL_INVOCATION',
    resourceId: invocation.id,
    status: status === 'COMPLETED' ? 'SUCCESS' : 'FAILURE',
    details: {
      toolId,
      riskTier: policy.riskTier,
      connectionId,
      taskId,
      taskStepId,
      attemptsUsed,
      status,
      errorMessage,
      idempotencyKey
    }
  });

  if (status === 'FAILED') {
    const error = new Error(errorMessage);
    error.statusCode = 502;
    error.errorCode = 'TOOL_EXECUTION_FAILED';
    throw error;
  }

  return {
    invocationId: invocation.id,
    status: 'COMPLETED',
    result: sanitized
  };
}

/**
 * Resolves approval state (approves or denies a pending tool invocation).
 * @param {{ approvalId: string, userId: string, decision: 'APPROVED' | 'DENIED' }} params
 */
export async function resolveToolApproval({ approvalId, userId, decision, decisionReason = null }) {
  const approval = await prisma.toolApproval.findUnique({
    where: { id: approvalId },
    include: { invocation: true }
  });

  if (!approval || approval.invocation.userId !== userId) {
    const error = new Error('Approval not found or does not belong to user');
    error.statusCode = 404;
    error.errorCode = 'APPROVAL_NOT_FOUND';
    throw error;
  }

  if (approval.status !== 'PENDING') {
    const error = new Error(`Approval has already been resolved (${approval.status})`);
    error.statusCode = 400;
    error.errorCode = 'APPROVAL_ALREADY_RESOLVED';
    throw error;
  }

  if (decision === 'APPROVED' && new Date() > approval.expiresAt) {
    await prisma.toolApproval.update({
      where: { id: approvalId },
      data: { status: 'EXPIRED', resolvedAt: new Date() }
    });
    const error = new Error('Approval request has expired and must be requested again');
    error.statusCode = 400;
    error.errorCode = 'APPROVAL_EXPIRED';
    throw error;
  }

  const updated = await prisma.toolApproval.update({
    where: { id: approvalId },
    data: {
      status: decision,
      approvedBy: decision === 'APPROVED' ? userId : null,
      decisionReason: decisionReason ? String(decisionReason).slice(0, 500) : null,
      resolvedAt: new Date()
    }
  });

  if (decision === 'DENIED') {
    await prisma.toolInvocation.update({
      where: { id: approval.invocationId },
      data: { status: 'DENIED', errorMessage: 'Action was denied by user' }
    });
  }

  await auditService.logEvent({
    action: decision === 'APPROVED' ? 'TOOL_APPROVAL_GRANTED' : 'TOOL_APPROVAL_DENIED',
    userId,
    resourceType: 'TOOL_APPROVAL',
    resourceId: approvalId,
    details: {
      invocationId: approval.invocationId,
      actionDigest: approval.actionDigest
    }
  });

  return updated;
}
