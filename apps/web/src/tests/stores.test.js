import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useAuthStore } from '../stores/authStore.js';
import { useFridayStore } from '../stores/fridayStore.js';
import { useVoiceStore } from '../stores/voiceStore.js';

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

  it('manages Phase 3 autonomous task planning, execution, approval, pause, retry, and cancel', async () => {
    const prevFetch = globalThis.fetch;
    const requests = [];
    const baseTask = {
      id: 'task-1',
      objective: 'Summarize inbox and draft reply',
      status: 'AWAITING_APPROVAL',
      steps: [
        { id: 'step-1', stepKey: 'search_inbox', title: 'Search inbox', status: 'COMPLETED', riskTier: 'READ_ONLY' },
        { id: 'step-2', stepKey: 'draft_email', title: 'Draft reply', status: 'AWAITING_APPROVAL', riskTier: 'WRITE_REVERSIBLE', requiresApproval: true },
      ],
    };

    globalThis.fetch = async (url, options = {}) => {
      requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
      if (url.endsWith('/friday/tasks') && options.method === 'POST') {
        return { ok: true, json: async () => ({ status: 'success', data: { task: baseTask } }) };
      }
      if (url.endsWith('/friday/tasks/task-1/execute')) {
        return { ok: true, json: async () => ({ status: 'success', data: { task: { ...baseTask, status: 'AWAITING_APPROVAL' } } }) };
      }
      if (url.endsWith('/friday/tasks/task-1/steps/step-2/approve')) {
        return {
          ok: true,
          json: async () => ({
            status: 'success',
            data: {
              task: {
                ...baseTask,
                status: 'COMPLETED',
                finalResult: { answer: 'Draft prepared safely.' },
                steps: [
                  baseTask.steps[0],
                  { ...baseTask.steps[1], status: 'COMPLETED', approvalStatus: 'APPROVED' },
                ],
              },
            },
          }),
        };
      }
      if (url.endsWith('/friday/tasks/task-1/pause')) {
        return { ok: true, json: async () => ({ status: 'success', data: { task: { ...baseTask, status: 'PAUSED' } } }) };
      }
      if (url.endsWith('/friday/tasks/task-1/steps/step-2/retry')) {
        return { ok: true, json: async () => ({ status: 'success', data: { task: { ...baseTask, status: 'RUNNING' } } }) };
      }
      if (url.endsWith('/friday/tasks/task-1/cancel')) {
        return { ok: true, json: async () => ({ status: 'success', data: { task: { ...baseTask, status: 'CANCELLED' } } }) };
      }
      return { ok: true, json: async () => ({ status: 'success', data: { tasks: [baseTask] } }) };
    };

    try {
      const created = await useFridayStore.getState().createTask({
        objective: 'Summarize inbox and draft reply',
        autoExecute: false
      });
      assert.equal(created.id, 'task-1');
      assert.equal(useFridayStore.getState().activeTask.id, 'task-1');

      const executed = await useFridayStore.getState().executeTask('task-1');
      assert.equal(executed.status, 'AWAITING_APPROVAL');

      const approved = await useFridayStore.getState().approveTaskStep('task-1', 'step-2', 'Looks accurate');
      assert.equal(approved.status, 'COMPLETED');
      assert.equal(useFridayStore.getState().activeTask.finalResult.answer, 'Draft prepared safely.');

      const paused = await useFridayStore.getState().pauseTask('task-1');
      assert.equal(paused.status, 'PAUSED');

      const retried = await useFridayStore.getState().retryTaskStep('task-1', 'step-2');
      assert.equal(retried.status, 'RUNNING');

      const cancelled = await useFridayStore.getState().cancelTask('task-1');
      assert.equal(cancelled.status, 'CANCELLED');

      assert.ok(requests.some((r) => r.url.endsWith('/friday/tasks/task-1/steps/step-2/approve') && r.body.reason === 'Looks accurate'));
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('useVoiceStore manages voice settings, session turn states, and logout reset cleanly', async () => {
    useVoiceStore.getState().resetVoiceStore();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      if (url.endsWith('/friday/voice/settings') && (!options.method || options.method === 'GET')) {
        return {
          ok: true,
          json: async () => ({
            status: 'success',
            data: { settings: { languageMode: 'en', speakingSpeed: 1.0, wakeWordEnabled: false } }
          })
        };
      }
      if (url.endsWith('/friday/voice/settings') && options.method === 'PATCH') {
        const body = JSON.parse(options.body);
        return {
          ok: true,
          json: async () => ({
            status: 'success',
            data: { settings: { languageMode: 'hi', speakingSpeed: 1.2, wakeWordEnabled: true, ...body } }
          })
        };
      }
      return { ok: true, json: async () => ({ status: 'success', data: {} }) };
    };

    try {
      const initial = await useVoiceStore.getState().fetchVoiceSettings();
      assert.equal(initial.languageMode, 'en');

      const updated = await useVoiceStore.getState().updateVoiceSettings({ languageMode: 'hi', wakeWordEnabled: true });
      assert.equal(updated.languageMode, 'hi');
      assert.equal(useVoiceStore.getState().voiceSettings.wakeWordEnabled, true);

      let mockWs;
      await useVoiceStore.getState().connectVoiceSession({
        conversationId: 'conv-1',
        createSocket: () => {
          mockWs = {
            readyState: 1,
            sent: [],
            listeners: {},
            addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
            emit(ev, p) { (this.listeners[ev] || []).forEach((fn) => fn(p)); },
            send(s) { this.sent.push(JSON.parse(s)); },
            close() { this.readyState = 3; }
          };
          return mockWs;
        }
      });

      mockWs.emit('message', { data: JSON.stringify({ type: 'session.ready', sessionId: 'vs-store-1' }) });
      assert.equal(useVoiceStore.getState().isConnected, true);

      const turnId = useVoiceStore.getState().startVoiceTurn({ activationMode: 'ptt' });
      assert.equal(turnId, 1);
      assert.equal(useVoiceStore.getState().voiceState, 'LISTENING');

      useVoiceStore.getState().interruptVoice();
      assert.equal(useVoiceStore.getState().voiceState, 'INTERRUPTED');

      await useAuthStore.getState().logout();
      assert.equal(useVoiceStore.getState().isConnected, false);
      assert.equal(useVoiceStore.getState().voiceState, 'IDLE');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
