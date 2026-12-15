import crypto from 'crypto';
import { WebSocket } from 'ws';
import { validateOutboundUrl } from '../../../security/ssrf.js';
import { BaseSttProvider } from './sttProvider.js';

const AZURE_REGION_RE = /^[a-z0-9-]{2,32}$/;

function buildSpeechMessage(headers, body = null) {
  const headerBlock = Object.entries(headers)
    .map(([k, v]) => `${k}:${v}`)
    .join('\r\n');
  if (Buffer.isBuffer(body)) {
    const headerBuf = Buffer.from(`${headerBlock}\r\n\r\n`, 'utf8');
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(headerBuf.length - 4, 0);
    return Buffer.concat([lenBuf, headerBuf.subarray(0, headerBuf.length - 4), Buffer.from('\r\n', 'utf8'), body]);
  }
  return `${headerBlock}\r\n\r\n${body || ''}`;
}

function buildWavHeader(sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(0, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(0, 40);
  return header;
}

export class AzureSttProvider extends BaseSttProvider {
  constructor(wsFactory = null) {
    super({ id: 'azure', label: 'Azure AI Speech STT' });
    this.wsFactory = wsFactory || ((url, opts) => new WebSocket(url, opts));
  }

  validateConfig(config) {
    super.validateConfig(config);
    const region = String(config?.region || '').trim().toLowerCase();
    if (!AZURE_REGION_RE.test(region)) {
      const err = new Error('Azure Speech region must be a valid region identifier (e.g. centralindia, eastus).');
      err.statusCode = 400;
      err.errorCode = 'STT_PROVIDER_NOT_CONFIGURED';
      throw err;
    }
  }

  async createStream({
    apiKey,
    region = process.env.AZURE_SPEECH_REGION,
    languageMode = 'auto',
    sampleRate = 16000,
    signal = null,
    onTranscript = () => {},
    onError = () => {},
    onClose = () => {}
  }) {
    this.validateConfig({ apiKey, region });
    const cleanRegion = String(region).trim().toLowerCase();
    const requestId = crypto.randomBytes(16).toString('hex');
    const locale = languageMode === 'hi' ? 'hi-IN' : 'en-IN';
    const targetUrl = languageMode === 'auto'
      ? `wss://${cleanRegion}.stt.speech.microsoft.com/speech/universal/v2`
      : `wss://${cleanRegion}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(locale)}`;

    validateOutboundUrl(targetUrl, ['stt.speech.microsoft.com'], { allowWebSockets: true });

    let seq = 0;
    let closed = false;
    let headerSent = false;

    const ws = this.wsFactory(targetUrl, {
      headers: {
        'Ocp-Apim-Subscription-Key': apiKey.trim(),
        'X-ConnectionId': requestId
      }
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      try { ws.close(); } catch { /* ignore */ }
    };

    if (signal) {
      if (signal.aborted) cleanup();
      else signal.addEventListener('abort', cleanup, { once: true });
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
        const error = new Error(`Azure STT connection failed: ${err?.message || 'handshake error'}`);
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

    // Send speech.config + optional multi-language identification context
    if (!closed && ws.readyState === 1) {
      ws.send(
        buildSpeechMessage(
          {
            Path: 'speech.config',
            'X-RequestId': requestId,
            'Content-Type': 'application/json; charset=utf-8'
          },
          JSON.stringify({
            context: {
              system: { name: 'FridayVoice', version: '2.1.0' }
            }
          })
        )
      );
      if (languageMode === 'auto') {
        ws.send(
          buildSpeechMessage(
            {
              Path: 'speech.context',
              'X-RequestId': requestId,
              'Content-Type': 'application/json; charset=utf-8'
            },
            JSON.stringify({
              phraseDetection: { mode: 'Conversation' },
              languageId: {
                languages: ['en-IN', 'hi-IN'],
                mode: 'DetectContinuous'
              }
            })
          )
        );
      }
    }

    const handleMessage = (raw) => {
      if (closed || signal?.aborted) return;
      const textMsg = typeof raw === 'string' ? raw : (raw?.data ? String(raw.data) : raw.toString('utf8'));
      const splitIdx = textMsg.indexOf('\r\n\r\n');
      const headerPart = splitIdx >= 0 ? textMsg.slice(0, splitIdx) : '';
      const bodyPart = splitIdx >= 0 ? textMsg.slice(splitIdx + 4) : textMsg;

      let parsed;
      try {
        parsed = JSON.parse(bodyPart);
      } catch {
        return;
      }

      const isPartial = /Path:\s*speech\.hypothesis/i.test(headerPart) || parsed.RecognitionStatus === 'Intermediate';
      const isFinal = /Path:\s*speech\.phrase/i.test(headerPart) || parsed.RecognitionStatus === 'Success';
      if (!isPartial && !isFinal) return;

      const text = String(parsed.Text || parsed.DisplayText || parsed.NBest?.[0]?.Display || '').trim();
      if (!text) return;

      seq += 1;
      const rawLang = parsed.PrimaryLanguage?.Language || locale;
      const shortLang = String(rawLang).toLowerCase().startsWith('hi') ? 'hi' : 'en';

      onTranscript({
        seq,
        text,
        isFinal: Boolean(isFinal && !isPartial),
        language: shortLang,
        confidence: typeof parsed.NBest?.[0]?.Confidence === 'number' ? parsed.NBest[0].Confidence : null,
        provider: this.id
      });
    };

    const handleRuntimeError = (err) => {
      if (closed || signal?.aborted) return;
      const wrapped = new Error(`Azure STT stream error: ${err?.message || 'socket failure'}`);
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
        const payload = headerSent
          ? pcmBuffer
          : Buffer.concat([buildWavHeader(Number(sampleRate) || 16000), pcmBuffer]);
        headerSent = true;
        ws.send(
          buildSpeechMessage(
            {
              Path: 'audio',
              'X-RequestId': requestId,
              'Content-Type': 'audio/x-wav'
            },
            payload
          )
        );
        return true;
      },
      finish() {
        if (closed || ws.readyState !== 1) return;
        try {
          ws.send(
            buildSpeechMessage({
              Path: 'audio',
              'X-RequestId': requestId,
              'Content-Type': 'audio/x-wav'
            }, Buffer.alloc(0))
          );
        } catch {
          // ignore
        }
      },
      close() {
        cleanup();
      }
    };
  }
}
