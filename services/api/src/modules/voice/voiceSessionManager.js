import crypto from 'crypto';
import { WebSocketServer } from 'ws';
import {
  VOICE_CLIENT_EVENTS,
  VOICE_SERVER_EVENTS,
  VOICE_STATES
} from '@friday-edith/voice-core';
import { config } from '../../config/index.js';
import { prisma } from '../../repositories/prisma.js';
import { isAllowedOrigin } from '../../middleware/validateOrigin.js';
import { verifyToken } from '../../security/crypto.js';
import { parseCookies } from '../../utils/cookies.js';
import { logger } from '../../utils/logger.js';
import { auditService } from '../audit/audit.service.js';
import { getUserVoiceSettings } from './voiceConfig.service.js';

const MAX_AUDIO_FRAME_BYTES = 64 * 1024; // 64 KB cap per WebSocket PCM frame

function rejectUpgrade(socket, statusCode, message) {
  if (!socket.writable) return;
  socket.write(
    `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`
  );
  socket.destroy();
}

function sendJson(ws, payload) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

async function authenticateWsUpgrade(req) {
  const origin = req.headers?.origin;
  if (origin && !isAllowedOrigin(origin)) {
    return { ok: false, statusCode: 403, message: 'Forbidden origin' };
  }

  let token = null;
  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else {
    const cookies = parseCookies(req);
    if (cookies[config.ACCESS_COOKIE_NAME]) {
      token = cookies[config.ACCESS_COOKIE_NAME];
    }
  }

  if (!token) {
    return { ok: false, statusCode: 401, message: 'Authentication required' };
  }

  try {
    const decoded = verifyToken(token, 'access');
    const user = await prisma.user.findUnique({
      where: { id: decoded.sub },
      select: { id: true, email: true, role: true, isActive: true }
    });
    if (!user?.isActive) {
      return { ok: false, statusCode: 401, message: 'Account unavailable' };
    }
    return { ok: true, user };
  } catch {
    return { ok: false, statusCode: 401, message: 'Invalid or expired token' };
  }
}

/**
 * Attaches the authenticated Phase 4 Voice WebSocket server onto an HTTP server without
 * exposing provider keys to clients or storing raw microphone audio to disk.
 *
 * @param {import('http').Server} httpServer
 * @param {{
 *   path?: string,
 *   onTurnEnd?: Function,
 *   onAudioFrame?: Function
 * }} [options]
 */
export function attachVoiceWebSocketServer(httpServer, options = {}) {
  const wsPath = options.path || '/v1/friday/voice/ws';
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const activeSessions = new Map();

  const upgradeHandler = async (req, socket, head) => {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (urlObj.pathname !== wsPath) return;

    const auth = await authenticateWsUpgrade(req);
    if (!auth.ok) {
      rejectUpgrade(socket, auth.statusCode, auth.message);
      return;
    }

    const conversationId = urlObj.searchParams.get('conversationId') || null;
    if (conversationId) {
      const conv = await prisma.conversation.findFirst({
        where: { id: conversationId, userId: auth.user.id },
        select: { id: true }
      });
      if (!conv) {
        rejectUpgrade(socket, 404, 'Conversation not found');
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, { user: auth.user, conversationId });
    });
  };

  httpServer.on('upgrade', upgradeHandler);

  wss.on('connection', async (ws, req, ctx) => {
    const sessionId = `vs_${crypto.randomBytes(8).toString('hex')}`;
    const userSettings = await getUserVoiceSettings(ctx.user.id).catch(() => null);

    const session = {
      sessionId,
      userId: ctx.user.id,
      conversationId: ctx.conversationId,
      state: VOICE_STATES.IDLE,
      activeTurnId: 0,
      highestTurnId: 0,
      interruptedTurns: new Set(),
      abortController: null,
      settings: userSettings,
      audioFrameCount: 0,
      sttHandle: null,
      ws
    };

    activeSessions.set(sessionId, session);

    await auditService.logEvent({
      action: 'VOICE_SESSION_STARTED',
      userId: ctx.user.id,
      resourceType: 'VOICE_SESSION',
      resourceId: sessionId,
      details: { conversationId: ctx.conversationId || null },
      ip: req.socket?.remoteAddress || null
    }).catch(() => {});

    sendJson(ws, {
      type: VOICE_SERVER_EVENTS.SESSION_READY,
      sessionId,
      conversationId: session.conversationId,
      settings: session.settings
    });

    const emitState = (nextState, turnId = session.activeTurnId) => {
      session.state = nextState;
      sendJson(ws, {
        type: VOICE_SERVER_EVENTS.STATE_CHANGE,
        sessionId,
        turnId,
        state: nextState
      });
    };

    const cancelActiveTurn = (reason = 'barge_in') => {
      if (session.activeTurnId > 0) {
        session.interruptedTurns.add(session.activeTurnId);
      }
      if (session.abortController) {
        try { session.abortController.abort(reason); } catch { /* ignore */ }
        session.abortController = null;
      }
      if (session.sttHandle && typeof session.sttHandle.close === 'function') {
        try { session.sttHandle.close(); } catch { /* ignore */ }
        session.sttHandle = null;
      }
      const interruptedId = session.activeTurnId;
      session.activeTurnId = 0;
      return interruptedId;
    };

    ws.on('message', async (rawBuf) => {
      let msg = null;
      try {
        msg = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        sendJson(ws, {
          type: VOICE_SERVER_EVENTS.ERROR,
          errorCode: 'INVALID_VOICE_FRAME',
          message: 'Voice payload must be valid JSON.'
        });
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === VOICE_CLIENT_EVENTS.PING) {
        sendJson(ws, { type: VOICE_SERVER_EVENTS.PONG, ts: Date.now() });
        return;
      }

      if (msg.type === VOICE_CLIENT_EVENTS.SESSION_CONFIG && msg.settings && typeof msg.settings === 'object') {
        session.settings = { ...(session.settings || {}), ...msg.settings };
        return;
      }

      if (msg.type === VOICE_CLIENT_EVENTS.TURN_START) {
        // Any overlapping turn is canceled cleanly first
        cancelActiveTurn('superseded_by_new_turn');

        const requestedId = Number(msg.turnId || 0);
        const turnId = requestedId > session.highestTurnId ? requestedId : session.highestTurnId + 1;
        session.activeTurnId = turnId;
        session.highestTurnId = turnId;
        session.abortController = new AbortController();

        const startState = msg.activationMode === 'wake_word'
          ? VOICE_STATES.WAKE_WORD_DETECTED
          : VOICE_STATES.LISTENING;
        emitState(startState, turnId);
        return;
      }

      if (msg.type === VOICE_CLIENT_EVENTS.AUDIO_FRAME) {
        const turnId = Number(msg.turnId || session.activeTurnId);
        if (!turnId || turnId !== session.activeTurnId || session.interruptedTurns.has(turnId)) {
          return; // Silently drop audio frames belonging to interrupted/stale turns
        }
        const b64 = typeof msg.pcmBase64 === 'string' ? msg.pcmBase64 : '';
        if (!b64 || Buffer.byteLength(b64, 'utf8') > MAX_AUDIO_FRAME_BYTES) {
          sendJson(ws, {
            type: VOICE_SERVER_EVENTS.ERROR,
            errorCode: 'AUDIO_FRAME_TOO_LARGE',
            message: 'Audio frame exceeds 64 KB limit.'
          });
          return;
        }
        session.audioFrameCount += 1;
        if (typeof options.onAudioFrame === 'function') {
          await options.onAudioFrame({
            session,
            turnId,
            pcmBuffer: Buffer.from(b64, 'base64'),
            emit: (payload) => sendJson(ws, payload),
            signal: session.abortController?.signal
          });
        }
        return;
      }

      if (msg.type === VOICE_CLIENT_EVENTS.INTERRUPT) {
        const interruptedTurnId = cancelActiveTurn('user_interrupt');
        emitState(VOICE_STATES.INTERRUPTED, interruptedTurnId);
        return;
      }

      if (msg.type === VOICE_CLIENT_EVENTS.TURN_END) {
        const turnId = Number(msg.turnId || session.activeTurnId);
        if (!turnId || turnId !== session.activeTurnId || session.interruptedTurns.has(turnId)) {
          return;
        }

        emitState(VOICE_STATES.PROCESSING, turnId);
        const signal = session.abortController?.signal;

        try {
          if (typeof options.onTurnEnd === 'function') {
            await options.onTurnEnd({
              session,
              turnId,
              signal,
              emitState: (st) => {
                if (!signal?.aborted && turnId === session.activeTurnId) emitState(st, turnId);
              },
              emit: (payload) => {
                if (!signal?.aborted && turnId === session.activeTurnId) {
                  sendJson(ws, { ...payload, turnId });
                }
              }
            });
          }
          if (!signal?.aborted && turnId === session.activeTurnId) {
            emitState(VOICE_STATES.IDLE, turnId);
            session.activeTurnId = 0;
          }
        } catch (err) {
          if (signal?.aborted) return;
          logger.error({ err: err?.message, sessionId, turnId }, 'Voice turn processing failed');
          sendJson(ws, {
            type: VOICE_SERVER_EVENTS.ERROR,
            turnId,
            errorCode: err?.errorCode || 'VOICE_TURN_FAILED',
            message: err?.message || 'Voice processing failed.'
          });
          emitState(VOICE_STATES.ERROR, turnId);
        }
      }
    });

    ws.on('close', () => {
      cancelActiveTurn('socket_closed');
      activeSessions.delete(sessionId);
    });
  });

  return {
    wss,
    activeSessions,
    close: async () => {
      httpServer.off('upgrade', upgradeHandler);
      for (const s of activeSessions.values()) {
        try { s.ws.close(1001, 'server_shutdown'); } catch { /* ignore */ }
      }
      activeSessions.clear();
      await new Promise((resolve) => wss.close(() => resolve()));
    }
  };
}
