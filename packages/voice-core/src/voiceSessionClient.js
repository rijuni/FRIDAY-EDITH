import { VOICE_CLIENT_EVENTS, VOICE_SERVER_EVENTS, VOICE_STATES } from './contracts.js';
import { VoiceTurnTracker } from './turnTracker.js';

/**
 * Platform-agnostic full-duplex WebSocket voice session client with exponential reconnect,
 * 8-state lifecycle updates, and deterministic local barge-in frame discarding.
 */
export class VoiceSessionClient {
  constructor({
    url,
    createSocket = null,
    reconnectDelaysMs = [500, 1000, 2000, 4000],
    onStateChange = () => {},
    onEvent = () => {}
  }) {
    this.url = url;
    this.createSocket = createSocket || ((targetUrl) => new globalThis.WebSocket(targetUrl));
    this.reconnectDelaysMs = reconnectDelaysMs;
    this.onStateChange = onStateChange;
    this.onEvent = onEvent;

    this.state = VOICE_STATES.IDLE;
    this.socket = null;
    this.sessionId = null;
    this.turnTracker = new VoiceTurnTracker();
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.closedIntentionally = false;
  }

  _setState(nextState, meta = {}) {
    if (this.state === nextState && !meta.force) return;
    this.state = nextState;
    this.onStateChange(nextState, meta);
  }

  connect() {
    this.closedIntentionally = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const ws = this.createSocket(this.url);
    this.socket = ws;

    const handleMessage = (raw) => {
      let msg = null;
      try {
        const text = typeof raw === 'string' ? raw : (raw?.data ?? String(raw));
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === VOICE_SERVER_EVENTS.SESSION_READY) {
        this.sessionId = msg.sessionId || null;
        this.reconnectAttempts = 0;
        this._setState(VOICE_STATES.IDLE, { sessionId: this.sessionId });
      } else if (msg.type === VOICE_SERVER_EVENTS.STATE_CHANGE && msg.state) {
        const allowIdle = msg.state === VOICE_STATES.IDLE
          && (!msg.turnId || this.turnTracker.activeTurnId === 0 || this.turnTracker.isCurrentTurn(msg.turnId));
        if (!msg.turnId || this.turnTracker.isCurrentTurn(msg.turnId) || allowIdle) {
          this._setState(msg.state, msg);
        }
      } else if (msg.type === VOICE_SERVER_EVENTS.TTS_AUDIO) {
        if (!this.turnTracker.acceptAudioFrame(msg.turnId, msg.seq)) {
          return; // Drop interrupted or out-of-order audio frames immediately
        }
      } else if (msg.type === VOICE_SERVER_EVENTS.ERROR) {
        this._setState(VOICE_STATES.ERROR, { error: msg.message || 'Voice session error', errorCode: msg.errorCode });
      }

      this.onEvent(msg);
    };

    const handleClose = () => {
      if (this.socket === ws) this.socket = null;
      if (this.closedIntentionally) {
        this._setState(VOICE_STATES.IDLE);
        return;
      }
      if (this.reconnectAttempts < this.reconnectDelaysMs.length) {
        const delay = this.reconnectDelaysMs[this.reconnectAttempts];
        this.reconnectAttempts += 1;
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
      } else {
        this._setState(VOICE_STATES.ERROR, { error: 'Voice connection lost after retries.' });
      }
    };

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('message', handleMessage);
      ws.addEventListener('close', handleClose);
    } else {
      ws.onmessage = handleMessage;
      ws.onclose = handleClose;
    }

    return ws;
  }

  send(payload) {
    if (!this.socket || (typeof this.socket.readyState === 'number' && this.socket.readyState !== 1)) {
      return false;
    }
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  startTurn({ activationMode = 'ptt', languageMode = 'auto', sampleRate = 16000 } = {}) {
    const turnId = this.turnTracker.beginTurn();
    this._setState(
      activationMode === 'wake_word' ? VOICE_STATES.WAKE_WORD_DETECTED : VOICE_STATES.LISTENING,
      { turnId, activationMode }
    );
    this.send({
      type: VOICE_CLIENT_EVENTS.TURN_START,
      turnId,
      activationMode,
      languageMode,
      sampleRate
    });
    return turnId;
  }

  sendAudioFrame(pcmBase64, turnId = this.turnTracker.activeTurnId) {
    if (!this.turnTracker.isCurrentTurn(turnId)) return false;
    return this.send({
      type: VOICE_CLIENT_EVENTS.AUDIO_FRAME,
      turnId,
      pcmBase64
    });
  }

  endTurn(turnId = this.turnTracker.activeTurnId) {
    if (!this.turnTracker.isCurrentTurn(turnId)) return false;
    this._setState(VOICE_STATES.PROCESSING, { turnId });
    return this.send({
      type: VOICE_CLIENT_EVENTS.TURN_END,
      turnId
    });
  }

  interrupt() {
    const interruptedTurnId = this.turnTracker.interruptCurrentTurn();
    this._setState(VOICE_STATES.INTERRUPTED, { turnId: interruptedTurnId });
    if (interruptedTurnId > 0) {
      this.send({
        type: VOICE_CLIENT_EVENTS.INTERRUPT,
        turnId: interruptedTurnId
      });
    }
    return interruptedTurnId;
  }

  updateConfig(settings) {
    return this.send({
      type: VOICE_CLIENT_EVENTS.SESSION_CONFIG,
      settings
    });
  }

  disconnect() {
    this.closedIntentionally = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.turnTracker.reset();
    if (this.socket) {
      try { this.socket.close(1000, 'client_disconnect'); } catch { /* ignore */ }
      this.socket = null;
    }
    this._setState(VOICE_STATES.IDLE);
  }
}
