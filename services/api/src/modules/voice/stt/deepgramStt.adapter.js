import { WebSocket } from 'ws';
import { validateOutboundUrl } from '../../../security/ssrf.js';
import { BaseSttProvider } from './sttProvider.js';

function mapDeepgramLanguage(languageMode) {
  if (languageMode === 'hi') return 'hi';
  if (languageMode === 'en') return 'en-IN';
  return 'multi'; // Supports bilingual English + Hindi code-switching
}

export class DeepgramSttProvider extends BaseSttProvider {
  constructor(wsFactory = null) {
    super({ id: 'deepgram', label: 'Deepgram Nova-3' });
    this.wsFactory = wsFactory || ((url, opts) => new WebSocket(url, opts));
  }

  async createStream({
    apiKey,
    languageMode = 'auto',
    sampleRate = 16000,
    signal = null,
    onTranscript = () => {},
    onError = () => {},
    onClose = () => {}
  }) {
    this.validateConfig({ apiKey });

    const dgLang = mapDeepgramLanguage(languageMode);
    const params = new URLSearchParams({
      model: 'nova-3',
      language: dgLang,
      encoding: 'linear16',
      sample_rate: String(Number(sampleRate) || 16000),
      channels: '1',
      interim_results: 'true',
      punctuate: 'true',
      smart_format: 'true',
      endpointing: '300'
    });

    const targetUrl = `wss://api.deepgram.com/v1/listen?${params.toString()}`;
    validateOutboundUrl(targetUrl, ['api.deepgram.com'], { allowWebSockets: true });

    let seq = 0;
    let closed = false;

    const ws = this.wsFactory(targetUrl, {
      headers: {
        Authorization: `Token ${apiKey.trim()}`
      }
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      try { ws.close(); } catch { /* ignore */ }
    };

    if (signal) {
      if (signal.aborted) {
        cleanup();
      } else {
        signal.addEventListener('abort', cleanup, { once: true });
      }
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const onOpen = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const onInitError = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const error = new Error(`Deepgram connection failed: ${err?.message || 'handshake error'}`);
        error.statusCode = 502;
        error.errorCode = 'STT_PROVIDER_UNAVAILABLE';
        reject(error);
      };

      if (ws.readyState === 1) {
        settled = true;
        resolve();
        return;
      }
      ws.once?.('open', onOpen) ?? ws.addEventListener?.('open', onOpen, { once: true });
      ws.once?.('error', onInitError) ?? ws.addEventListener?.('error', onInitError, { once: true });
    });

    const handleMessage = (raw) => {
      if (closed || signal?.aborted) return;
      let payload;
      try {
        const text = typeof raw === 'string' ? raw : (raw?.data ? String(raw.data) : raw.toString('utf8'));
        payload = JSON.parse(text);
      } catch {
        return;
      }

      if (payload?.type === 'Error' || payload?.error) {
        const err = new Error(payload.message || payload.error || 'Deepgram transcription error');
        err.errorCode = 'STT_STREAM_ERROR';
        onError(err);
        return;
      }

      const alt = payload?.channel?.alternatives?.[0];
      const transcript = String(alt?.transcript || '').trim();
      if (!transcript) return;

      seq += 1;
      const detectedLang = payload?.channel?.detected_language
        || (Array.isArray(alt?.languages) && alt.languages[0])
        || (languageMode === 'hi' ? 'hi' : 'en');

      onTranscript({
        seq,
        text: transcript,
        isFinal: Boolean(payload.is_final),
        language: detectedLang,
        confidence: typeof alt?.confidence === 'number' ? alt.confidence : null,
        provider: this.id
      });
    };

    const handleRuntimeError = (err) => {
      if (closed || signal?.aborted) return;
      const wrapped = new Error(`Deepgram stream error: ${err?.message || 'socket failure'}`);
      wrapped.errorCode = 'STT_PROVIDER_UNAVAILABLE';
      onError(wrapped);
    };

    const handleClose = (code) => {
      if (!closed) {
        closed = true;
        onClose({ provider: this.id, code });
      }
    };

    if (typeof ws.on === 'function') {
      ws.on('message', handleMessage);
      ws.on('error', handleRuntimeError);
      ws.on('close', handleClose);
    } else if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('message', handleMessage);
      ws.addEventListener('error', handleRuntimeError);
      ws.addEventListener('close', handleClose);
    }

    return {
      provider: this.id,
      pushAudio(pcmBuffer) {
        if (closed || signal?.aborted || ws.readyState !== 1) return false;
        ws.send(pcmBuffer);
        return true;
      },
      finish() {
        if (closed || ws.readyState !== 1) return;
        try {
          ws.send(JSON.stringify({ type: 'CloseStream' }));
        } catch {
          // ignore if closing
        }
      },
      close() {
        cleanup();
      }
    };
  }
}
