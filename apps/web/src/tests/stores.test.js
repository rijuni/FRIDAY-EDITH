import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useAuthStore } from '../stores/authStore.js';
import { useFridayStore } from '../stores/fridayStore.js';

function createSseStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
}

describe('Frontend Zustand stores (authStore & fridayStore)', () => {
  beforeEach(() => {
    useFridayStore.getState().resetState();
    useAuthStore.setState({ user: null, isAuthenticated: false, isCheckingSession: false });
  });

  it('useAuthStore.logout resets both auth state and useFridayStore conversation state', async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      assert.equal(url, '/v1/auth/logout');
      return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
    };

    try {
      useAuthStore.getState().setUser({ id: 'u1', email: 'u1@example.com', role: 'USER' });
      useFridayStore.setState({
        activeConversationId: 'conv_1',
        messages: [{ id: 'm1', role: 'user', content: 'secret prompt' }]
      });

      await useAuthStore.getState().logout();

      assert.equal(useAuthStore.getState().isAuthenticated, false);
      assert.equal(useAuthStore.getState().user, null);
      assert.equal(useFridayStore.getState().activeConversationId, null);
      assert.deepEqual(useFridayStore.getState().messages, []);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('useFridayStore reassembles split SSE chunks cleanly and surfaces isMock metadata', async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      if (url === '/v1/friday/conversations' && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: { conversation: { id: 'conv_123', title: 'New F.R.I.D.A.Y. Session' } }
          }),
          { status: 201 }
        );
      }

      if (url === '/v1/friday/conversations/conv_123/messages') {
        const stream = createSseStream([
          'data: {"event":"meta","metadata":{"is_mock":true}}\n\n',
          'data: {"event":"chunk","text":"Hel',
          'lo from "}\n\ndata: {"event":"chunk","text":"F.R.I.D.A.Y."}\n\n',
          'data: {"event":"done"}\n\n'
        ]);
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        });
      }

      if (url.startsWith('/v1/friday/conversations?')) {
        return new Response(
          JSON.stringify({
            data: {
              conversations: [{ id: 'conv_123', title: 'Test streaming prompt' }],
              pagination: { total: 1, limit: 25, offset: 0, hasMore: false }
            }
          }),
          { status: 200 }
        );
      }

      return new Response('{}', { status: 404 });
    };

    try {
      await useFridayStore.getState().sendMessage('Test streaming prompt');
      const state = useFridayStore.getState();

      assert.equal(state.isStreaming, false);
      assert.equal(state.error, null);
      assert.equal(state.isMockResponse, true);
      assert.equal(state.messages.length, 2);
      assert.equal(state.messages[0].role, 'user');
      assert.equal(state.messages[1].role, 'assistant');
      assert.equal(state.messages[1].content, 'Hello from F.R.I.D.A.Y.');
      assert.equal(state.messages[1].isMock, true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('useFridayStore preserves lastFailedPrompt and emits honest error without fake assistant fallback', async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      if (url === '/v1/friday/conversations' && init.method === 'POST') {
        return new Response(
          JSON.stringify({ data: { conversation: { id: 'conv_err', title: 'New' } } }),
          { status: 201 }
        );
      }
      return new Response(JSON.stringify({ message: 'Python AI service offline' }), { status: 502 });
    };

    try {
      await useFridayStore.getState().sendMessage('Diagnose failure');
      const state = useFridayStore.getState();

      assert.equal(state.isStreaming, false);
      assert.match(state.error || '', /Python AI service offline/);
      assert.equal(state.lastFailedPrompt, 'Diagnose failure');
      assert.equal(state.messages.filter((m) => m.role === 'assistant').length, 0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('useFridayStore uploads pendingAttachments and links attachmentIds when sending', async () => {
    const prevFetch = globalThis.fetch;
    let observedMessageBody = null;
    let observedUpload = null;

    globalThis.fetch = async (url, init = {}) => {
      if (url === '/v1/friday/conversations' && init.method === 'POST') {
        return new Response(
          JSON.stringify({ data: { conversation: { id: 'conv_att', title: 'New' } } }),
          { status: 201 }
        );
      }
      if (url.startsWith('/v1/friday/conversations/conv_att/attachments/upload') && init.method === 'POST') {
        observedUpload = {
          url,
          headers: init.headers,
          body: init.body
        };
        return new Response(
          JSON.stringify({
            data: {
              attachment: {
                id: 'att_db_1',
                conversationId: 'conv_att',
                filename: 'spec.md',
                mimeType: 'text/markdown',
                sizeBytes: 18
              }
            }
          }),
          { status: 201 }
        );
      }
      if (url === '/v1/friday/conversations/conv_att/messages' && init.method === 'POST') {
        observedMessageBody = JSON.parse(init.body);
        const stream = createSseStream([
          'data: {"event":"chunk","text":"Reviewed spec.md"}\n\n',
          'data: {"event":"done"}\n\n'
        ]);
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        });
      }
      if (url.startsWith('/v1/friday/conversations?')) {
        return new Response(JSON.stringify({ data: { conversations: [], pagination: {} } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    try {
      useFridayStore.getState().setPreferences({
        selectedModel: 'gpt-4o',
        systemPrompt: 'Custom prompt',
        temperature: 0.4
      });
      const filePayload = new Blob(['# Spec\nHello world'], { type: 'text/markdown' });
      useFridayStore.getState().addPendingAttachment({
        tempId: 'tmp_1',
        filename: 'spec.md',
        mimeType: 'text/markdown',
        sizeBytes: 18,
        file: filePayload,
        content: '# Spec\nHello world'
      });

      await useFridayStore.getState().sendMessage('');
      const state = useFridayStore.getState();

      assert.equal(state.pendingAttachments.length, 0);
      assert.ok(observedUpload);
      assert.ok(observedUpload.url.includes('filename=spec.md'));
      const uploadMime = observedUpload.headers instanceof Headers
        ? observedUpload.headers.get('x-file-mime-type')
        : (observedUpload.headers['X-File-Mime-Type'] || observedUpload.headers['x-file-mime-type']);
      assert.equal(uploadMime, 'text/markdown');
      assert.deepEqual(observedMessageBody.attachmentIds, ['att_db_1']);
      assert.equal(observedMessageBody.model, 'gpt-4o');
      assert.equal(observedMessageBody.temperature, 0.4);
      assert.equal(state.messages[0].attachments[0].filename, 'spec.md');
      assert.equal(state.messages[1].content, 'Reviewed spec.md');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('useFridayStore supports semantic memory search, approveMemory, and rejectMemory', async () => {
    const prevFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', body: init.body });
      if (url === '/v1/friday/memory?q=kubernetes') {
        return new Response(JSON.stringify({
          data: {
            memories: [
              { id: 'm1', category: 'project_context', status: 'PENDING_APPROVAL', content: 'Kubernetes rollout' }
            ]
          }
        }), { status: 200 });
      }
      if (url === '/v1/friday/memory/m1/approve') {
        return new Response(JSON.stringify({
          data: {
            memory: { id: 'm1', category: 'project_context', status: 'APPROVED', content: 'Kubernetes rollout confirmed' }
          }
        }), { status: 200 });
      }
      if (url === '/v1/friday/memory/m1/reject') {
        return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    try {
      const okSearch = await useFridayStore.getState().fetchMemories('kubernetes');
      assert.equal(okSearch, true);
      assert.equal(useFridayStore.getState().memories[0].status, 'PENDING_APPROVAL');

      const okApprove = await useFridayStore.getState().approveMemory('m1', { content: 'Kubernetes rollout confirmed' });
      assert.equal(okApprove, true);
      assert.equal(useFridayStore.getState().memories[0].status, 'APPROVED');

      const okReject = await useFridayStore.getState().rejectMemory('m1');
      assert.equal(okReject, true);
      assert.equal(useFridayStore.getState().memories.length, 0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
