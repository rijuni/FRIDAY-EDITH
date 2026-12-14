import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { app } from '../app.js';
import { config } from '../config/index.js';
import { prisma } from '../repositories/prisma.js';
import { authService } from '../modules/auth/auth.service.js';

test('F.R.I.D.A.Y. API: Conversation CRUD, ownership isolation, SSE proxy auth, and persistence', async () => {
  const server = app.listen(0);
  const port = server.address().port;
  const baseUrl = `http://localhost:${port}/v1/friday`;

  // Ephemeral local mock upstream representing Python friday-ai service
  let observedUpstreamHeaders = null;
  let observedChatPayload = null;
  let failRetryOnce = true;
  const mockAiServer = http.createServer((req, res) => {
    observedUpstreamHeaders = req.headers;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/v1/health/ready' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ready' }));
        return;
      }

      if (req.url === '/v1/chat/models' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'success', data: { provider_mode: 'mock', models: [{ id: 'claude-3-7-sonnet', label: 'Mock · Claude-style' }] } }));
        return;
      }

      if (req.url === '/v1/documents/parse' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'success',
            data: {
              filename: 'notes.md',
              mime_type: 'text/markdown',
              total_chars: 76,
              chunk_count: 1,
              chunks: [{ chunk_index: 0, text: '# Authentication\nSecure tokens and neural streaming architecture.', char_count: 66 }]
            }
          })
        );
        return;
      }

      if (req.url === '/v1/embeddings' && req.method === 'POST') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', errorCode: 'PROVIDER_NOT_CONFIGURED', message: 'Offline mock fallback' }));
        return;
      }

      if (req.url === '/v1/memory/extract' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'success', data: { candidates: [] } }));
        return;
      }

      if (req.url === '/v1/chat/stream') {
        observedUpstreamHeaders = req.headers;
        try {
          observedChatPayload = JSON.parse(rawBody || '{}');
        } catch {
          observedChatPayload = null;
        }
      }

      if (req.url === '/v1/chat/stream' && failRetryOnce && observedChatPayload?.messages?.at(-1)?.content?.includes('Retry after temporary provider outage')) {
        failRetryOnce = false;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', errorCode: 'PROVIDER_UNAVAILABLE', message: 'Provider unavailable' }));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache'
      });
      res.write('event: citations\ndata: {"event":"citations","metadata":{"citations":[{"id":"chunk-1","source":"Personal/notes.md","knowledgeBaseId":"kb-test","chunkIndex":0,"label":"S1"}]}}\n\n');
      res.write('event: thinking\ndata: {"event":"thinking","text":"Thinking...","metadata":{"is_mock":true}}\n\n');
      // Deliberately split JSON frame across two chunks to verify SSE buffering
      res.write('event: chunk\ndata: {"event":"chunk","te');
      res.write('xt":"Hello from ","metadata":{"is_mock":true}}\n\n');
      res.write('event: chunk\ndata: {"event":"chunk","text":"F.R.I.D.A.Y.","metadata":{"is_mock":true}}\n\n');
      res.write('event: done\ndata: {"event":"done","text":"","metadata":{"is_mock":true}}\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => mockAiServer.listen(0, '127.0.0.1', resolve));
  const aiPort = mockAiServer.address().port;
  const previousAiUrl = process.env.FRIDAY_AI_SERVICE_URL;
  process.env.FRIDAY_AI_SERVICE_URL = `http://127.0.0.1:${aiPort}`;

  const createdUserIds = [];

  try {
    // 1. Register owner (User A) and second user (User B)
    const userA = await authService.register({
      email: `friday_owner_${Date.now()}@friday.corp`,
      password: 'FridayTestSecret123!',
      name: 'Friday Owner'
    });
    createdUserIds.push(userA.user.id);

    const userB = await authService.register({
      email: `friday_other_${Date.now()}@friday.corp`,
      password: 'FridayTestSecret123!',
      name: 'Other User'
    });
    createdUserIds.push(userB.user.id);

    const tokenA = userA.tokens.accessToken;
    const tokenB = userB.tokens.accessToken;

    // 2. Create conversation as User A
    const createRes = await fetch(`${baseUrl}/conversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({
        modelPreference: 'claude-3-7-sonnet'
      })
    });
    assert.equal(createRes.status, 201);
    const createData = await createRes.json();
    const convId = createData.data.conversation.id;
    assert.ok(convId);

    // 3. List conversations with pagination metadata
    const listRes = await fetch(`${baseUrl}/conversations?limit=10&offset=0`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.ok(listData.data.conversations.some((c) => c.id === convId));
    assert.equal(typeof listData.data.pagination.total, 'number');

    const modelsRes = await fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(modelsRes.status, 200);
    assert.equal((await modelsRes.json()).data.provider_mode, 'mock');

    const kbRes = await fetch(`${baseUrl}/knowledge-bases`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ name: 'Personal', description: 'Private test corpus' })
    });
    assert.equal(kbRes.status, 201);
    const knowledgeBaseId = (await kbRes.json()).data.knowledgeBase.id;
    const ingestRes = await fetch(`${baseUrl}/knowledge-bases/${knowledgeBaseId}/documents`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ filename: 'notes.md', mimeType: 'text/markdown', content: Buffer.from('# Authentication\nSecure tokens remain private.').toString('base64'), encoding: 'base64' })
    });
    assert.equal(ingestRes.status, 201);
    assert.equal((await ingestRes.json()).data.document.chunkCount, 1);
    const documentsRes = await fetch(`${baseUrl}/knowledge-bases/${knowledgeBaseId}/documents`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal((await documentsRes.json()).data.documents[0].filename, 'notes.md');
    const crossUserKbRes = await fetch(`${baseUrl}/knowledge-bases/${knowledgeBaseId}/documents`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(crossUserKbRes.status, 404);

    const memoryRes = await fetch(`${baseUrl}/memory`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ category: 'user_preference', content: 'Prefers concise answers.' })
    });
    assert.equal(memoryRes.status, 201);
    const memoryId = (await memoryRes.json()).data.memory.id;

    // 4. Ownership isolation: User B must receive 403 on GET, POST message, DELETE
    const otherGetRes = await fetch(`${baseUrl}/conversations/${convId}`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(otherGetRes.status, 403);

    const otherMsgRes = await fetch(`${baseUrl}/conversations/${convId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenB}`
      },
      body: JSON.stringify({ content: 'Unauthorized probe' })
    });
    assert.equal(otherMsgRes.status, 403);

    const otherDeleteRes = await fetch(`${baseUrl}/conversations/${convId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(otherDeleteRes.status, 403);

    // 5a. Profile update, runtime status & support report endpoints
    const profileRes = await fetch(`http://localhost:${port}/v1/auth/me`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({ name: 'Tony Updated' })
    });
    assert.equal(profileRes.status, 200);
    const profileData = await profileRes.json();
    assert.equal(profileData.data.user.name, 'Tony Updated');

    const statusRes = await fetch(`${baseUrl}/status`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.equal(statusData.data.subsystems.api.status, 'online');
    assert.equal(statusData.data.subsystems.database.status, 'online');
    assert.equal(statusData.data.subsystems.fridayAi.status, 'online');

    const supportRes = await fetch(`${baseUrl}/support`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({
        category: 'bug',
        subject: 'Sample verification issue',
        description: 'Testing support ticket persistence in Prisma AuditLog.'
      })
    });
    assert.equal(supportRes.status, 201);
    const supportData = await supportRes.json();
    assert.match(supportData.data.report.id, /^SUP-/);

    // 5b. Attach file cleanly through document parser & reject cross-user upload
    const otherAttachRes = await fetch(`${baseUrl}/conversations/${convId}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenB}`
      },
      body: JSON.stringify({
        filename: 'notes.md',
        mimeType: 'text/markdown',
        content: Buffer.from('# Test Notes\nAttach content.').toString('base64'),
        encoding: 'base64'
      })
    });
    assert.equal(otherAttachRes.status, 403);

    const attachRes = await fetch(`${baseUrl}/conversations/${convId}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({
        filename: 'notes.md',
        mimeType: 'text/markdown',
        content: '# Test Notes\nAttach content.'
      })
    });
    assert.equal(attachRes.status, 201);
    const attachData = await attachRes.json();
    const attachmentId = attachData.data.attachment.id;
    assert.equal(attachData.data.attachment.filename, 'notes.md');

    // 5c. Send message with attachmentIds & verify SSE streaming + internal service auth headers + DB persistence
    const msgRes = await fetch(`${baseUrl}/conversations/${convId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': 'node-to-py-corr-1',
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({
        content: 'Explain neural streaming architecture',
        attachmentIds: [attachmentId]
      })
    });
    assert.equal(msgRes.status, 200);
    assert.ok(msgRes.headers.get('content-type').includes('text/event-stream'));
    const sseBody = await msgRes.text();
    assert.ok(sseBody.includes('Hello from '));
    assert.ok(sseBody.includes('F.R.I.D.A.Y.'));

    assert.equal(observedUpstreamHeaders['x-internal-service-token'], config.INTERNAL_SERVICE_SECRET);
    assert.equal(observedUpstreamHeaders['x-user-id'], userA.user.id);
    assert.equal(observedUpstreamHeaders['x-request-id'], 'node-to-py-corr-1');
    assert.match(observedChatPayload.messages.at(-1).content, /\[Attached File: notes\.md/);
    assert.equal(observedChatPayload.knowledge_chunks.length, 1);
    assert.equal(observedChatPayload.knowledge_chunks[0].knowledge_base_id, knowledgeBaseId);
    assert.equal(observedChatPayload.memories[0].id, memoryId);

    // 6. Verify both user & assistant messages + attachments persisted + title auto-updated
    const getRes = await fetch(`${baseUrl}/conversations/${convId}`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(getRes.status, 200);
    const getData = await getRes.json();
    const conv = getData.data.conversation;
    assert.equal(conv.title, 'Explain neural streaming architecture');
    assert.equal(conv.messages.length, 2);
    assert.equal(conv.messages[0].role, 'user');
    assert.equal(conv.messages[0].attachments.length, 1);
    assert.equal(conv.messages[0].attachments[0].filename, 'notes.md');
    assert.equal(conv.messages[1].role, 'assistant');
    assert.equal(conv.messages[1].content, 'Hello from F.R.I.D.A.Y.');
    assert.equal(JSON.parse(conv.messages[1].metadata).citations[0].label, 'S1');

    const retryPrompt = 'Retry after temporary provider outage';
    const failedSend = await fetch(`${baseUrl}/conversations/${convId}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ content: retryPrompt })
    });
    assert.equal(failedSend.status, 503);
    const retrySend = await fetch(`${baseUrl}/conversations/${convId}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ content: retryPrompt })
    });
    assert.equal(retrySend.status, 200);
    const retryTranscript = await retrySend.text();
    assert.ok(retryTranscript.includes('Hello from '));
    const retryConversation = await prisma.conversation.findUnique({
      where: { id: convId }, include: { messages: { orderBy: { createdAt: 'asc' } } }
    });
    assert.equal(retryConversation.messages.length, 4, 'retry must reuse the saved user message instead of duplicating it');

    const otherMemoryDelete = await fetch(`${baseUrl}/memory/${memoryId}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(otherMemoryDelete.status, 404);
    const deleteMemoryRes = await fetch(`${baseUrl}/memory/${memoryId}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(deleteMemoryRes.status, 200);
    const deleteDocumentRes = await fetch(`${baseUrl}/knowledge-bases/${knowledgeBaseId}/documents`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ filename: 'notes.md' })
    });
    assert.equal(deleteDocumentRes.status, 200);
    const documentsAfterDelete = await fetch(`${baseUrl}/knowledge-bases/${knowledgeBaseId}/documents`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal((await documentsAfterDelete.json()).data.documents.length, 0);
    const deleteKbRes = await fetch(`${baseUrl}/knowledge-bases/${knowledgeBaseId}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(deleteKbRes.status, 200);

    // 7. Owner can delete conversation cleanly
    const deleteRes = await fetch(`${baseUrl}/conversations/${convId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(deleteRes.status, 200);

    // 8. Unauthenticated request rejected
    const unauthRes = await fetch(`${baseUrl}/conversations`);
    assert.equal(unauthRes.status, 401);
  } finally {
    if (previousAiUrl === undefined) {
      delete process.env.FRIDAY_AI_SERVICE_URL;
    } else {
      process.env.FRIDAY_AI_SERVICE_URL = previousAiUrl;
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    mockAiServer.close();
    server.close();
  }
});

test('F.R.I.D.A.Y. API: Token usage tracking, auth failure strictness, and graceful real-provider failover', async () => {
  const server = app.listen(0);
  const port = server.address().port;
  const baseUrl = `http://localhost:${port}/v1/friday`;

  const observedModels = [];
  const fakeUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/chat/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'success',
          data: {
            provider_mode: 'auto',
            models: [
              { id: 'gpt-4o', label: 'OpenAI · GPT-4o', provider: 'openai', is_default_for_provider: true },
              { id: 'claude-sonnet-4-6', label: 'Anthropic · Claude Sonnet 4.6', provider: 'anthropic', is_default_for_provider: true }
            ]
          }
        }));
        return;
      }

      if (req.url === '/v1/embeddings' && req.method === 'POST') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', errorCode: 'PROVIDER_NOT_CONFIGURED', message: 'Offline' }));
        return;
      }

      if (req.url === '/v1/memory/extract' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'success', data: { candidates: [] } }));
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      observedModels.push(body.model);

      if (body.model === 'gpt-4o' && body.messages.at(-1).content.includes('TRIGGER_AUTH_FAIL')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: error\ndata: {"event":"error","errorCode":"PROVIDER_AUTH_FAILED","message":"Invalid API key"}\n\n');
        res.end();
        return;
      }

      if (body.model === 'gpt-4o' && body.messages.at(-1).content.includes('TRIGGER_FAILOVER')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: error\ndata: {"event":"error","errorCode":"PROVIDER_UNAVAILABLE","message":"Primary unreachable"}\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: chunk\ndata: {"event":"chunk","text":"Real answer from ${body.model}","metadata":{"is_mock":false,"provider":"${body.model}"}}\n\n`);
      res.write(`event: done\ndata: {"event":"done","text":"","metadata":{"is_mock":false,"provider":"${body.model}","prompt_tokens":15,"completion_tokens":8,"total_tokens":23}}\n\n`);
      res.end();
    });
  });

  await new Promise((resolve) => fakeUpstream.listen(0, '127.0.0.1', resolve));
  const aiPort = fakeUpstream.address().port;
  const previousAiUrl = process.env.FRIDAY_AI_SERVICE_URL;
  process.env.FRIDAY_AI_SERVICE_URL = `http://127.0.0.1:${aiPort}`;

  let ownerId = null;
  try {
    const owner = await authService.register({
      email: `provider_failover_${Date.now()}@friday.corp`,
      password: 'FridayTestSecret123!',
      name: 'Provider Owner'
    });
    ownerId = owner.user.id;
    const token = owner.tokens.accessToken;

    const convRes = await fetch(`${baseUrl}/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ modelPreference: 'gpt-4o' })
    });
    const convId = (await convRes.json()).data.conversation.id;

    // 1. Token usage persisted on real response
    const okMsgRes = await fetch(`${baseUrl}/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ content: 'Normal real query', model: 'gpt-4o' })
    });
    assert.equal(okMsgRes.status, 200);
    await okMsgRes.text();

    // 2. Auth failure NEVER falls back to failover provider or mock
    const authFailRes = await fetch(`${baseUrl}/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ content: 'TRIGGER_AUTH_FAIL', model: 'gpt-4o' })
    });
    assert.equal(authFailRes.status, 401);
    const authFailBody = await authFailRes.json();
    assert.equal(authFailBody.errorCode, 'PROVIDER_AUTH_FAILED');

    // 3. Transient outage triggers graceful failover to alternate real provider (claude-sonnet-4-6)
    const failoverRes = await fetch(`${baseUrl}/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ content: 'TRIGGER_FAILOVER', model: 'gpt-4o' })
    });
    assert.equal(failoverRes.status, 200);
    const failoverBody = await failoverRes.text();
    assert.ok(failoverBody.includes('Real answer from claude-sonnet-4-6'));
    assert.ok(failoverBody.includes('"fallback_from":"gpt-4o"'));

    const convData = await (await fetch(`${baseUrl}/conversations/${convId}`, {
      headers: { Authorization: `Bearer ${token}` }
    })).json();
    const assistantMsgs = convData.data.conversation.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistantMsgs.length, 2);
    const meta1 = JSON.parse(assistantMsgs[0].metadata);
    assert.equal(meta1.total_tokens, 23);
    assert.equal(meta1.is_mock, false);
    const meta2 = JSON.parse(assistantMsgs[1].metadata);
    assert.equal(meta2.fallback_from, 'gpt-4o');
    assert.equal(meta2.fallback_provider, 'anthropic');
    assert.deepEqual(observedModels, ['gpt-4o', 'gpt-4o', 'gpt-4o', 'claude-sonnet-4-6']);
  } finally {
    if (previousAiUrl === undefined) delete process.env.FRIDAY_AI_SERVICE_URL;
    else process.env.FRIDAY_AI_SERVICE_URL = previousAiUrl;
    if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } });
    fakeUpstream.close();
    server.close();
  }
});

test('F.R.I.D.A.Y. Phase 2: Semantic memory approval/dedup, embedding persistence, KB duplicate/re-index, and RAG isolation', async () => {
  const server = app.listen(0);
  const port = server.address().port;
  const baseUrl = `http://localhost:${port}/v1/friday`;

  let embedCallCount = 0;
  let lastChatBody = null;
  let versionCounter = 1;
  const phase2Upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8') || '{}';
      const json = (() => { try { return JSON.parse(raw); } catch { return {}; } })();

      if (req.url === '/v1/embeddings' && req.method === 'POST') {
        embedCallCount += 1;
        const vectors = (json.texts || []).map((t) => {
          const low = String(t).toLowerCase();
          if (low.includes('kubernetes') || low.includes('helm') || low.includes('cluster')) return [0.95, 0.05, 0.0];
          if (low.includes('postgres') || low.includes('mysql') || low.includes('database')) return [0.05, 0.95, 0.0];
          return [0.0, 0.05, 0.95];
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'success',
          data: { provider: 'gemini', model: 'gemini-embedding-001', dimensions: 3, is_mock: false, embeddings: vectors }
        }));
        return;
      }

      if (req.url === '/v1/documents/parse' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const content = versionCounter === 1
          ? 'Cluster deployment guide using Kubernetes and Helm charts.'
          : 'Updated cluster guide using Kubernetes, Helm charts, and canary rollouts.';
        res.end(JSON.stringify({
          status: 'success',
          data: {
            filename: 'ops.pdf',
            mime_type: 'application/pdf',
            total_chars: content.length,
            total_bytes: 512,
            page_count: versionCounter === 1 ? 2 : 3,
            content_sha256: versionCounter === 1 ? 'a'.repeat(64) : 'b'.repeat(64),
            metadata: { page_count: versionCounter === 1 ? 2 : 3 },
            chunk_count: 1,
            chunks: [{
              chunk_index: 0,
              text: content,
              char_count: content.length,
              token_count: 14,
              page_number: 2,
              section_label: 'Deployment',
              char_start: 0,
              char_end: content.length
            }]
          }
        }));
        return;
      }

      if (req.url === '/v1/memory/extract' && req.method === 'POST') {
        const msg = String(json.user_message || '');
        const candidates = [];
        if (msg.includes('MySQL 8.4')) {
          candidates.push({
            memory_type: 'ONGOING_PROJECT',
            category: 'project_context',
            content: 'Building F.R.I.D.A.Y. on MySQL 8.4 database backend',
            confidence: 0.94,
            importance: 0.85,
            requires_approval: false
          });
        }
        if (msg.includes('weekends')) {
          candidates.push({
            memory_type: 'INFERRED_INFO',
            category: 'personal_fact',
            content: 'Usually deploys production workloads on weekends',
            confidence: 0.68,
            importance: 0.6,
            requires_approval: true
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'success', data: { candidates } }));
        return;
      }

      if (req.url === '/v1/chat/stream' && req.method === 'POST') {
        lastChatBody = json;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: citations\ndata: {"event":"citations","metadata":{"citations":[{"id":"c1","source":"Infra/ops.pdf","title":"ops.pdf","knowledgeBaseId":"kb","chunkIndex":0,"pageNumber":2,"label":"S1"}]}}\n\n');
        res.write('event: chunk\ndata: {"event":"chunk","text":"Deployment uses Helm charts [S1].","metadata":{"is_mock":false,"model":"gemini-3.8-flash","provider":"gemini"}}\n\n');
        res.write('event: done\ndata: {"event":"done","text":"","metadata":{"is_mock":false,"model":"gemini-3.8-flash","provider":"gemini","total_tokens":30}}\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'success', data: {} }));
    });
  });

  await new Promise((resolve) => phase2Upstream.listen(0, '127.0.0.1', resolve));
  const aiPort = phase2Upstream.address().port;
  const previousAiUrl = process.env.FRIDAY_AI_SERVICE_URL;
  process.env.FRIDAY_AI_SERVICE_URL = `http://127.0.0.1:${aiPort}`;

  const userIds = [];
  try {
    const owner = await authService.register({ email: `p2_owner_${Date.now()}@friday.corp`, password: 'Phase2Password123!', name: 'P2 Owner' });
    const other = await authService.register({ email: `p2_other_${Date.now()}@friday.corp`, password: 'Phase2Password123!', name: 'P2 Other' });
    userIds.push(owner.user.id, other.user.id);
    const hdrA = { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.tokens.accessToken}` };
    const hdrB = { 'Content-Type': 'application/json', Authorization: `Bearer ${other.tokens.accessToken}` };

    // 1. KB ingestion with embeddings, duplicate SHA-256 detection, and versioned re-indexing
    const kb = (await (await fetch(`${baseUrl}/knowledge-bases`, { method: 'POST', headers: hdrA, body: JSON.stringify({ name: 'Infra' }) })).json()).data.knowledgeBase;

    const firstUp = await fetch(`${baseUrl}/knowledge-bases/${kb.id}/documents`, {
      method: 'POST', headers: hdrA,
      body: JSON.stringify({ filename: 'ops.pdf', mimeType: 'application/pdf', content: 'JVBERi0xLjQK', encoding: 'base64' })
    });
    assert.equal(firstUp.status, 201);
    const firstDoc = (await firstUp.json()).data.document;
    assert.equal(firstDoc.embeddingModel, 'gemini-embedding-001');
    assert.equal(firstDoc.pageCount, 2);

    const dupUp = await fetch(`${baseUrl}/knowledge-bases/${kb.id}/documents`, {
      method: 'POST', headers: hdrA,
      body: JSON.stringify({ filename: 'ops.pdf', mimeType: 'application/pdf', content: 'JVBERi0xLjQK', encoding: 'base64' })
    });
    assert.equal(dupUp.status, 200);
    assert.equal((await dupUp.json()).data.document.deduplicated, true);

    versionCounter = 2;
    const reindexUp = await fetch(`${baseUrl}/knowledge-bases/${kb.id}/documents`, {
      method: 'POST', headers: hdrA,
      body: JSON.stringify({ filename: 'ops.pdf', mimeType: 'application/pdf', content: 'JVBERi0xLjUK', encoding: 'base64' })
    });
    assert.equal(reindexUp.status, 201);
    const reindexedDoc = (await reindexUp.json()).data.document;
    assert.equal(reindexedDoc.reindexed, true);
    assert.equal(reindexedDoc.version, 2);

    // 2. Semantic memory dedup + inferred approval gating + isolation
    const mem1 = await fetch(`${baseUrl}/memory`, {
      method: 'POST', headers: hdrA,
      body: JSON.stringify({ category: 'project_context', content: 'Kubernetes orchestration on production cluster' })
    });
    assert.equal(mem1.status, 201);

    const memDup = await fetch(`${baseUrl}/memory`, {
      method: 'POST', headers: hdrA,
      body: JSON.stringify({ category: 'project_context', content: 'Kubernetes orchestration on production cluster' })
    });
    assert.equal(memDup.status, 200);
    assert.equal((await memDup.json()).data.deduplicated, true);

    // 3. Chat turn runs semantic RAG + auto extraction
    const conv = (await (await fetch(`${baseUrl}/conversations`, { method: 'POST', headers: hdrA, body: JSON.stringify({}) })).json()).data.conversation;
    const chatRes = await fetch(`${baseUrl}/conversations/${conv.id}/messages`, {
      method: 'POST', headers: hdrA,
      body: JSON.stringify({ content: 'We use MySQL 8.4 database and usually deploy on weekends. How are rollouts done?' })
    });
    assert.equal(chatRes.status, 200);
    await chatRes.text();

    // Unfiltered semantic RAG candidate forwarding + page provenance + approved-only memories
    assert.ok(lastChatBody.query_embedding?.length === 3);
    assert.equal(lastChatBody.knowledge_chunks[0].page_number, 2);
    assert.equal(lastChatBody.knowledge_chunks[0].embedding.length, 3);
    assert.ok(embedCallCount >= 2);

    const allMemories = (await (await fetch(`${baseUrl}/memory`, { headers: hdrA })).json()).data.memories;
    const inferredPending = allMemories.find((m) => m.memoryType === 'INFERRED_INFO');
    assert.ok(inferredPending, 'Expected inferred memory candidate from turn');
    assert.equal(inferredPending.status, 'PENDING_APPROVAL');

    // Other user cannot approve owner's pending memory
    const crossApprove = await fetch(`${baseUrl}/memory/${inferredPending.id}/approve`, { method: 'POST', headers: hdrB, body: JSON.stringify({}) });
    assert.equal(crossApprove.status, 404);

    // Owner confirms with edit -> becomes APPROVED
    const okApprove = await fetch(`${baseUrl}/memory/${inferredPending.id}/approve`, {
      method: 'POST', headers: hdrA,
      body: JSON.stringify({ content: 'Deploys production updates on weekends' })
    });
    assert.equal(okApprove.status, 200);
    assert.equal((await okApprove.json()).data.memory.status, 'APPROVED');

    // Semantic search endpoint ranks matching memories cleanly
    const searchRes = await fetch(`${baseUrl}/memory?q=${encodeURIComponent('cluster helm')}`, { headers: hdrA });
    assert.equal(searchRes.status, 200);
    const rankedMems = (await searchRes.json()).data.memories;
    assert.ok(rankedMems.length >= 1);
    assert.ok(rankedMems[0].content.includes('Kubernetes'));

    // Document deletion cascades indexed chunks cleanly
    const delDoc = await fetch(`${baseUrl}/knowledge-bases/${kb.id}/documents`, {
      method: 'DELETE', headers: hdrA, body: JSON.stringify({ filename: 'ops.pdf' })
    });
    assert.equal(delDoc.status, 200);
    const remainingChunks = await prisma.documentChunk.count({ where: { knowledgeBaseId: kb.id } });
    assert.equal(remainingChunks, 0);
  } finally {
    if (previousAiUrl === undefined) delete process.env.FRIDAY_AI_SERVICE_URL;
    else process.env.FRIDAY_AI_SERVICE_URL = previousAiUrl;
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    phase2Upstream.close();
    server.close();
  }
});
