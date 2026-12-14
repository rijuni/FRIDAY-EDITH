import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from '../app.js';
import { prisma } from '../repositories/prisma.js';
import { integrationService } from '../modules/integrations/integration.service.js';
import { googleAdapter } from '../modules/integrations/adapters/google.adapter.js';
import { evaluateToolPolicy } from '../modules/integrations/policyGateway.js';
import { invokeTool, resolveToolApproval } from '../modules/integrations/invocationWorker.js';
import { listRegisteredTools, registerTool } from '../modules/integrations/toolRegistry.js';
import { resolveParamTemplates } from '../modules/agent/agent.orchestrator.js';

function extractCookieMap(res) {
  const rawList = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const map = {};
  for (const raw of rawList) {
    const [pair] = raw.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) {
      map[pair.slice(0, eq).trim()] = decodeURIComponent(pair.slice(eq + 1).trim());
    }
  }
  return map;
}

function buildCookieHeader(cookieMap) {
  return Object.entries(cookieMap)
    .filter(([, val]) => Boolean(val))
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

async function registerAndLogin(baseUrl, email, name) {
  const res = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'StrongPassword123!', name })
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  const cookieMap = extractCookieMap(res);
  return {
    user: body.data.user,
    headers: {
      'Content-Type': 'application/json',
      Cookie: buildCookieHeader(cookieMap),
      'X-CSRF-Token': cookieMap.friday_csrf_token
    }
  };
}

async function cleanupUserTree(userId) {
  if (!userId) return;
  await prisma.toolApproval.deleteMany({ where: { invocation: { userId } } });
  await prisma.toolInvocation.deleteMany({ where: { userId } });
  await prisma.agentTaskStep.deleteMany({ where: { task: { userId } } });
  await prisma.agentTask.deleteMany({ where: { userId } });
  await prisma.integrationConnection.deleteMany({ where: { userId } });
  await prisma.integrationState.deleteMany({ where: { userId } });
  await prisma.auditLog.deleteMany({ where: { userId } });
  await prisma.session.deleteMany({ where: { userId } });
  await prisma.conversation.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
}

test('Phase 3 Tool Registry & Policy Gateway: 3-tier classification, strict schema, single-use & expired approvals', async () => {
  const tools = listRegisteredTools();
  const byId = new Map(tools.map((t) => [t.id, t]));

  assert.equal(byId.get('calculator')?.riskTier, 'READ_ONLY');
  assert.equal(byId.get('rag_search')?.riskTier, 'READ_ONLY');
  assert.equal(byId.get('memory_search')?.riskTier, 'READ_ONLY');
  assert.equal(byId.get('report_format')?.riskTier, 'READ_ONLY');
  assert.equal(byId.get('gmail_create_draft')?.riskTier, 'WRITE_REVERSIBLE');
  assert.equal(byId.get('gmail_send_message')?.riskTier, 'SENSITIVE');
  assert.equal(byId.get('calendar_create_event')?.riskTier, 'SENSITIVE');
  assert.equal(byId.get('sample_write')?.riskTier, 'SENSITIVE');

  // Strict JSON parameter schema rejects unknown fields and type mismatches
  await assert.rejects(
    () =>
      evaluateToolPolicy({
        user: { id: 'u_schema', role: 'USER' },
        toolId: 'calculator',
        params: { expression: '2+2', unexpectedFlag: true }
      }),
    (err) => err.errorCode === 'INVALID_TOOL_PARAMETER'
  );
  await assert.rejects(
    () =>
      evaluateToolPolicy({
        user: { id: 'u_schema', role: 'USER' },
        toolId: 'report_format',
        params: { title: 'Hi', summary: 'Summary body', sections: 'not-array' }
      }),
    (err) => err.errorCode === 'INVALID_TOOL_PARAMETER'
  );

  // Template parameter substitution
  const resolved = resolveParamTemplates(
    {
      title: 'Briefing',
      summary: 'Found items: {{steps.search_emails.data.resultCount}}',
      sections: [{ heading: 'Emails', body: '{{steps.search_emails.data.messages}}' }]
    },
    new Map([['search_emails', { data: { resultCount: 2, messages: [{ id: 'm1', subject: 'Invoice' }] } }]])
  );
  assert.equal(resolved.summary, 'Found items: 2');
  assert.ok(typeof resolved.sections[0].body === 'string' && resolved.sections[0].body.includes('Invoice'));

  const user = await prisma.user.create({
    data: {
      email: `agent_policy_${Date.now()}@stark.corp`,
      name: 'Policy Tester',
      passwordHash: 'dummy_hash',
      role: 'USER'
    }
  });

  try {
    const auth = await integrationService.createAuthorizationUrl({
      userId: user.id,
      provider: 'google',
      redirectUri: 'https://app.friday-edith.internal/cb',
      scopes: ['write']
    });
    const conn = await integrationService.handleOAuthCallback({
      state: auth.state,
      code: 'code_policy',
      redirectUri: 'https://app.friday-edith.internal/cb',
      codeVerifier: auth.codeVerifier,
      exchangeTokenFn: async () => ({ accessToken: 'tok_policy', scopes: ['write', 'gmail:write'] })
    });

    await assert.rejects(
      () =>
        evaluateToolPolicy({
          user,
          toolId: 'gmail_send_message',
          connectionId: conn.id,
          params: { to: 'a@stark.corp', subject: 'Hi', body: 'Hello', extraInjected: 'nope' }
        }),
      (err) => err.errorCode === 'INVALID_TOOL_PARAMETER'
    );

    const params = { target: 'docs/policy', content: 'Approve budget' };
    const req1 = await invokeTool({
      user,
      toolId: 'sample_write',
      params,
      connectionId: conn.id,
      idempotencyKey: `idem_1_${Date.now()}`
    });
    assert.equal(req1.status, 'PENDING_APPROVAL');

    await resolveToolApproval({
      approvalId: req1.approvalId,
      userId: user.id,
      decision: 'APPROVED'
    });

    const done = await invokeTool({
      user,
      toolId: 'sample_write',
      params,
      connectionId: conn.id,
      idempotencyKey: `idem_2_${Date.now()}`,
      approvalId: req1.approvalId
    });
    assert.equal(done.status, 'COMPLETED');

    // Single-use enforcement: same approvalId with same params & new idempotencyKey must be rejected
    await assert.rejects(
      () =>
        invokeTool({
          user,
          toolId: 'sample_write',
          params,
          connectionId: conn.id,
          idempotencyKey: `idem_replay_${Date.now()}`,
          approvalId: req1.approvalId
        }),
      (err) => err.errorCode === 'APPROVAL_ALREADY_CONSUMED'
    );

    // Expired approval check
    const req2 = await invokeTool({
      user,
      toolId: 'sample_write',
      params: { target: 'docs/exp', content: 'Expire test' },
      connectionId: conn.id,
      idempotencyKey: `idem_exp_${Date.now()}`
    });
    await prisma.toolApproval.update({
      where: { id: req2.approvalId },
      data: { expiresAt: new Date(Date.now() - 60000) }
    });
    await assert.rejects(
      () =>
        resolveToolApproval({
          approvalId: req2.approvalId,
          userId: user.id,
          decision: 'APPROVED'
        }),
      (err) => err.errorCode === 'APPROVAL_EXPIRED'
    );

    // Transient retry strictly for READ_ONLY tools
    let attempts = 0;
    const transientToolId = `test_transient_read_${Date.now()}`;
    registerTool({
      id: transientToolId,
      name: 'Transient Reader',
      description: 'Test transient read retries',
      riskClass: 'READ_ONLY',
      riskTier: 'READ_ONLY',
      requiredScopes: [],
      parametersSchema: { type: 'object', properties: { q: { type: 'string', minLength: 1 } }, required: ['q'], additionalProperties: false },
      execute: async ({ q }) => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error('Temporary network timeout');
          err.statusCode = 502;
          throw err;
        }
        return { q, ok: true, attempts };
      }
    });

    const retried = await invokeTool({
      user,
      toolId: transientToolId,
      params: { q: 'hello' },
      idempotencyKey: `idem_retry_${Date.now()}`
    });
    assert.equal(retried.status, 'COMPLETED');
    assert.equal(attempts, 2);
  } finally {
    await cleanupUserTree(user.id);
  }
});

test('Phase 3 Agent Orchestrator End-to-End: Clarification, DAG, Mocked Gmail Workflow, Approval, Param Edit Invalidation, Retry, Isolation, & Audit', async () => {
  const originalAiUrl = process.env.FRIDAY_AI_SERVICE_URL;
  const originalGoogleFetch = googleAdapter.fetchImpl;

  let aiMode = 'clarify_then_gmail_workflow';
  let googleSearchCalls = 0;
  let googleDraftCalls = 0;
  let failSecondSearch = false;

  const aiStubServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : {};

    if (req.url === '/v1/chat/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { models: [{ id: 'gemini-3.5-flash', provider: 'gemini', is_default_for_provider: true }] } }));
      return;
    }

    if (req.url === '/v1/agent/plan') {
      if (aiMode === 'provider_down') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', errorCode: 'PROVIDER_UNAVAILABLE', message: 'Upstream AI unavailable' }));
        return;
      }

      if (aiMode === 'clarify_then_gmail_workflow' && !body.clarifications) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              planner_model: 'gemini-3.5-flash',
              is_mock: true,
              plan: {
                goal_summary: 'Search Gmail invoices and prepare a draft reply',
                needs_clarification: true,
                clarification_questions: ['Who should receive the draft reply?'],
                steps: []
              }
            }
          })
        );
        return;
      }

      if (aiMode === 'clarify_then_gmail_workflow') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              planner_model: 'gemini-3.5-flash',
              is_mock: true,
              plan: {
                goal_summary: 'Search Gmail invoices, summarize findings, and create draft reply',
                needs_clarification: false,
                clarification_questions: [],
                steps: [
                  {
                    step_key: 'search_gmail',
                    title: 'Search Gmail for invoices',
                    step_type: 'TOOL',
                    tool_id: 'gmail_search_messages',
                    params: { query: 'invoice', maxResults: 5 },
                    depends_on: [],
                    risk_tier: 'READ_ONLY',
                    requires_approval: false
                  },
                  {
                    step_key: 'format_summary',
                    title: 'Format invoice summary report',
                    step_type: 'TOOL',
                    tool_id: 'report_format',
                    params: {
                      title: 'Invoice Briefing',
                      summary: 'Matches: {{steps.search_gmail.data.resultCount}}',
                      sections: [{ heading: 'Messages', body: '{{steps.search_gmail.data.messages}}' }]
                    },
                    depends_on: ['search_gmail'],
                    risk_tier: 'READ_ONLY',
                    requires_approval: false
                  },
                  {
                    step_key: 'draft_email',
                    title: 'Create Gmail draft reply',
                    step_type: 'TOOL',
                    tool_id: 'gmail_create_draft',
                    params: {
                      to: 'finance@stark.corp',
                      subject: 'Invoice Summary',
                      body: 'Draft briefing based on {{steps.search_gmail.data.resultCount}} matches.'
                    },
                    depends_on: ['format_summary'],
                    risk_tier: 'WRITE_REVERSIBLE',
                    requires_approval: true
                  }
                ]
              }
            }
          })
        );
        return;
      }

      if (aiMode === 'failure_retry_workflow') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              planner_model: 'gemini-3.5-flash',
              is_mock: true,
              plan: {
                goal_summary: 'Run calculator then fetch Gmail',
                needs_clarification: false,
                clarification_questions: [],
                steps: [
                  {
                    step_key: 'calc_total',
                    title: 'Calculate budget',
                    step_type: 'TOOL',
                    tool_id: 'calculator',
                    params: { expression: '1200 + 300' },
                    depends_on: []
                  },
                  {
                    step_key: 'fetch_mail',
                    title: 'Search Gmail updates',
                    step_type: 'TOOL',
                    tool_id: 'gmail_search_messages',
                    params: { query: 'budget', maxResults: 3 },
                    depends_on: ['calc_total']
                  }
                ]
              }
            }
          })
        );
        return;
      }

      // Simple write rejection workflow
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            planner_model: 'gemini-3.5-flash',
            is_mock: true,
            plan: {
              goal_summary: 'Send sensitive email immediately',
              needs_clarification: false,
              clarification_questions: [],
              steps: [
                {
                  step_key: 'send_msg',
                  title: 'Send email',
                  step_type: 'TOOL',
                  tool_id: 'gmail_send_message',
                  params: { to: 'ceo@stark.corp', subject: 'Status', body: 'All systems nominal.' },
                  depends_on: []
                }
              ]
            }
          }
        })
      );
      return;
    }

    if (req.url === '/v1/agent/synthesize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            summary: `Synthesized result for ${body.goal_summary} across ${(body.step_outputs || []).length} steps.`,
            model: 'gemini-3.5-flash',
            is_mock: true
          }
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => aiStubServer.listen(0, '127.0.0.1', resolve));
  const aiPort = aiStubServer.address().port;
  process.env.FRIDAY_AI_SERVICE_URL = `http://127.0.0.1:${aiPort}`;

  // Mock Google API HTTP adapter
  googleAdapter.fetchImpl = async (url) => {
    const sUrl = String(url);
    if (sUrl.includes('/messages?')) {
      if (failSecondSearch) {
        return {
          ok: false,
          status: 502,
          statusText: 'Bad Gateway',
          json: async () => ({ error: { message: 'Temporary Google outage' } })
        };
      }
      googleSearchCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ id: 'msg_101', threadId: 'thr_1' }] })
      };
    }
    if (sUrl.includes('/messages/msg_101')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'msg_101',
          threadId: 'thr_1',
          snippet: 'Q4 Invoice #442 attached',
          payload: { headers: [{ name: 'Subject', value: 'Q4 Invoice #442' }, { name: 'From', value: 'billing@vendor.test' }] }
        })
      };
    }
    if (sUrl.includes('/drafts')) {
      googleDraftCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'draft_900', message: { id: 'msg_draft_900', threadId: 'thr_1' } })
      };
    }
    return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) };
  };

  const apiServer = app.listen(0);
  const apiPort = apiServer.address().port;
  const baseUrl = `http://localhost:${apiPort}/v1`;

  let userAId;
  let userBId;

  try {
    const userA = await registerAndLogin(baseUrl, `agent_user_a_${Date.now()}@stark.corp`, 'Agent Owner');
    const userB = await registerAndLogin(baseUrl, `agent_user_b_${Date.now()}@stark.corp`, 'Other User');
    userAId = userA.user.id;
    userBId = userB.user.id;

    // Give User A an active mocked Google Workspace connection with gmail read + write scopes
    const googleAuth = await integrationService.createAuthorizationUrl({
      userId: userAId,
      provider: 'google',
      redirectUri: 'https://app.friday-edith.internal/cb',
      scopes: ['gmail:read', 'gmail:write']
    });
    await integrationService.handleOAuthCallback({
      state: googleAuth.state,
      code: 'code_google_agent',
      redirectUri: 'https://app.friday-edith.internal/cb',
      codeVerifier: googleAuth.codeVerifier,
      exchangeTokenFn: async () => ({
        accessToken: 'tok_google_agent',
        scopes: ['gmail:read', 'gmail:write']
      })
    });

    // 1. Create task requiring clarification
    const createRes = await fetch(`${baseUrl}/friday/tasks`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ objective: 'Check invoices in Gmail and prepare a draft reply' })
    });
    assert.equal(createRes.status, 201);
    let task = (await createRes.json()).data.task;
    assert.equal(task.status, 'PAUSED');
    assert.ok(task.clarifications?.questions?.length >= 1);

    // 2. Clarify and auto-execute -> runs READ_ONLY steps & pauses at draft_email for approval
    const clarifyRes = await fetch(`${baseUrl}/friday/tasks/${task.id}/clarify`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ answers: { recipient: 'finance@stark.corp' }, autoExecute: true })
    });
    assert.equal(clarifyRes.status, 200);
    task = (await clarifyRes.json()).data.task;
    assert.equal(task.status, 'AWAITING_APPROVAL');
    assert.equal(task.steps[0].status, 'COMPLETED');
    assert.equal(task.steps[1].status, 'COMPLETED');
    assert.ok(String(task.steps[1].output.data.markdown || '').includes('Matches: 1'));
    assert.equal(task.steps[2].status, 'AWAITING_APPROVAL');
    assert.ok(task.steps[2].approvalId);
    assert.equal(googleSearchCalls, 1);

    // 3. Modify pending approval step params -> invalidates stale approval cleanly
    const patchRes = await fetch(`${baseUrl}/friday/tasks/${task.id}/steps/${task.steps[2].id}`, {
      method: 'PATCH',
      headers: userA.headers,
      body: JSON.stringify({
        params: { to: 'ap@stark.corp', subject: 'Updated Invoice Summary', body: 'Updated draft body' }
      })
    });
    assert.equal(patchRes.status, 200);
    task = (await patchRes.json()).data.task;
    assert.equal(task.steps[2].status, 'PENDING');
    assert.equal(task.steps[2].approvalId, null);

    // 4. Resume execution -> must NOT re-execute COMPLETED search/format steps (duplicate prevention!)
    const resumeRes = await fetch(`${baseUrl}/friday/tasks/${task.id}/execute`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({})
    });
    assert.equal(resumeRes.status, 200);
    task = (await resumeRes.json()).data.task;
    assert.equal(task.status, 'AWAITING_APPROVAL');
    assert.equal(googleSearchCalls, 1); // Did NOT repeat Gmail search!
    assert.ok(task.steps[2].approvalId);

    // 5. Cross-user isolation check: User B must not access or approve User A's task
    const isoGet = await fetch(`${baseUrl}/friday/tasks/${task.id}`, { headers: userB.headers });
    assert.equal(isoGet.status, 404);
    const isoApprove = await fetch(`${baseUrl}/friday/tasks/${task.id}/steps/${task.steps[2].id}/approve`, {
      method: 'POST',
      headers: userB.headers,
      body: JSON.stringify({})
    });
    assert.equal(isoApprove.status, 404);

    // 6. Approve draft step -> completes task & synthesizes final report
    const approveRes = await fetch(`${baseUrl}/friday/tasks/${task.id}/steps/${task.steps[2].id}/approve`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ reason: 'Recipient updated and verified' })
    });
    assert.equal(approveRes.status, 200);
    task = (await approveRes.json()).data.task;
    assert.equal(task.status, 'COMPLETED');
    assert.equal(task.steps[2].status, 'COMPLETED');
    assert.equal(googleDraftCalls, 1);
    assert.ok(task.resultSummary.includes('Synthesized result'));

    // 7. Failed step recovery via POST /steps/:stepId/retry
    aiMode = 'failure_retry_workflow';
    failSecondSearch = true;
    const failCreate = await fetch(`${baseUrl}/friday/tasks`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ objective: 'Calculate budget and check Gmail', autoExecute: true })
    });
    assert.equal(failCreate.status, 201);
    let failTask = (await failCreate.json()).data.task;
    assert.equal(failTask.status, 'FAILED');
    assert.equal(failTask.steps[0].status, 'COMPLETED');
    assert.equal(failTask.steps[1].status, 'FAILED');

    failSecondSearch = false;
    const retryRes = await fetch(`${baseUrl}/friday/tasks/${failTask.id}/steps/${failTask.steps[1].id}/retry`, {
      method: 'POST',
      headers: userA.headers
    });
    assert.equal(retryRes.status, 200);
    failTask = (await retryRes.json()).data.task;
    assert.equal(failTask.status, 'COMPLETED');
    assert.equal(failTask.steps[0].output.data.result, 1500);
    assert.equal(failTask.steps[1].status, 'COMPLETED');

    // 7b. P1 regression: stale FAILED invocation replay cannot mark a PENDING step COMPLETED
    const replayFailedKey = `failed_replay_${Date.now()}`;
    await prisma.toolInvocation.create({
      data: {
        userId: userAId,
        toolId: 'calculator',
        status: 'FAILED',
        idempotencyKey: replayFailedKey,
        errorMessage: 'Simulated prior failure'
      }
    });
    await prisma.agentTaskStep.update({
      where: { id: failTask.steps[0].id },
      data: { status: 'PENDING', idempotencyKey: replayFailedKey }
    });
    await prisma.agentTask.update({
      where: { id: failTask.id },
      data: { status: 'PENDING', errorMessage: null }
    });
    const replayExecRes = await fetch(`${baseUrl}/friday/tasks/${failTask.id}/execute`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({})
    });
    assert.equal(replayExecRes.status, 200);
    const replayExecTask = (await replayExecRes.json()).data.task;
    assert.equal(replayExecTask.status, 'FAILED');
    assert.equal(replayExecTask.steps[0].status, 'FAILED');
    assert.ok(replayExecTask.steps[0].errorMessage.includes('Simulated prior failure'));

    // Resetting step[0] via executeTask when step is FAILED rotates key and recovers safely
    const recoverExecRes = await fetch(`${baseUrl}/friday/tasks/${failTask.id}/execute`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({})
    });
    assert.equal(recoverExecRes.status, 200);
    const recoveredTask = (await recoverExecRes.json()).data.task;
    assert.equal(recoveredTask.status, 'COMPLETED');
    assert.equal(recoveredTask.steps[0].status, 'COMPLETED');

    // 8. Rejecting a sensitive step cancels the task safely without side effects, and /clarify invalidates stale PENDING approvals
    aiMode = 'reject_workflow';
    const clarifyReplanCreate = await fetch(`${baseUrl}/friday/tasks`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ objective: 'Send status update before clarifying', autoExecute: true })
    });
    const clarifyReplanTask = (await clarifyReplanCreate.json()).data.task;
    assert.equal(clarifyReplanTask.status, 'AWAITING_APPROVAL');
    const oldPendingApprovalId = clarifyReplanTask.steps[0].approvalId;
    assert.ok(oldPendingApprovalId);

    const replanClarifyRes = await fetch(`${baseUrl}/friday/tasks/${clarifyReplanTask.id}/clarify`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ answers: { subject: 'Updated status' }, autoExecute: false })
    });
    assert.equal(replanClarifyRes.status, 200);
    const oldApprovalRow = await prisma.toolApproval.findUnique({ where: { id: oldPendingApprovalId } });
    assert.equal(oldApprovalRow.status, 'DENIED');
    const rejCreate = await fetch(`${baseUrl}/friday/tasks`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ objective: 'Send status update to CEO', autoExecute: true })
    });
    assert.equal(rejCreate.status, 201);
    let rejTask = (await rejCreate.json()).data.task;
    assert.equal(rejTask.status, 'AWAITING_APPROVAL');

    const rejectRes = await fetch(`${baseUrl}/friday/tasks/${rejTask.id}/steps/${rejTask.steps[0].id}/reject`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ reason: 'Not approved' })
    });
    assert.equal(rejectRes.status, 200);
    rejTask = (await rejectRes.json()).data.task;
    assert.equal(rejTask.status, 'CANCELLED');

    // 9. Pause & Cancel task lifecycle
    const pauseTaskCreate = await fetch(`${baseUrl}/friday/tasks`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ objective: 'Prepare another CEO notice', autoExecute: false })
    });
    const pauseTaskId = (await pauseTaskCreate.json()).data.task.id;
    const pauseRes = await fetch(`${baseUrl}/friday/tasks/${pauseTaskId}/pause`, {
      method: 'POST',
      headers: userA.headers
    });
    assert.equal(pauseRes.status, 200);
    assert.equal((await pauseRes.json()).data.task.status, 'PAUSED');

    const cancelRes = await fetch(`${baseUrl}/friday/tasks/${pauseTaskId}/cancel`, {
      method: 'POST',
      headers: userA.headers
    });
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json()).data.task.status, 'CANCELLED');

    const listRes = await fetch(`${baseUrl}/friday/tasks`, { headers: userA.headers });
    assert.equal(listRes.status, 200);
    assert.ok((await listRes.json()).data.tasks.length >= 4);

    // 10. Provider failure during planning surfaces clean 503 error and persists FAILED record
    aiMode = 'provider_down';
    const failPlanRes = await fetch(`${baseUrl}/friday/tasks`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ objective: 'Check system architecture' })
    });
    assert.equal(failPlanRes.status, 503);

    // 11. Audit log completeness check across task & governance lifecycle
    const logs = await prisma.auditLog.findMany({
      where: {
        userId: userAId,
        resourceType: { in: ['AGENT_TASK', 'TOOL_INVOCATION', 'TOOL_APPROVAL'] }
      },
      select: { action: true }
    });
    const actionSet = new Set(logs.map((l) => l.action));
    for (const expected of [
      'TASK_CREATED',
      'TASK_PLANNED',
      'TASK_EXECUTION_STARTED',
      'TASK_STEP_COMPLETED',
      'TASK_AWAITING_APPROVAL',
      'TOOL_APPROVAL_GRANTED',
      'TOOL_INVOKED',
      'TASK_COMPLETED',
      'TOOL_APPROVAL_DENIED',
      'TASK_PAUSED',
      'TASK_CANCELLED',
      'TASK_FAILED',
      'TASK_PLAN_FAILED'
    ]) {
      assert.ok(actionSet.has(expected), `Expected AuditLog action ${expected}`);
    }
  } finally {
    googleAdapter.fetchImpl = originalGoogleFetch;
    if (originalAiUrl === undefined) delete process.env.FRIDAY_AI_SERVICE_URL;
    else process.env.FRIDAY_AI_SERVICE_URL = originalAiUrl;
    apiServer.closeAllConnections?.();
    aiStubServer.closeAllConnections?.();
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => aiStubServer.close(resolve));
    await cleanupUserTree(userAId);
    await cleanupUserTree(userBId);
  }
});

test.after(async () => {
  await prisma.$disconnect();
});
