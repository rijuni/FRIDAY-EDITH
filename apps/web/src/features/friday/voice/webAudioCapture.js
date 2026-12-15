import { downsampleFloat32, float32ToPcm16, uint8ArrayToBase64 } from './audioUtils.js';

function mapCaptureError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone permission was denied. Allow microphone access in browser settings.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone input device was found.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Microphone is busy or unavailable in another application.';
  }
  return err?.message || 'Unable to start microphone capture.';
}

/**
 * Browser Web Audio microphone capture manager producing bounded 16 kHz Int16 PCM base64 frames.
 */
export class WebAudioCaptureManager {
  constructor({
    targetSampleRate = 16000,
    frameSamples = 512,
    onFrame = () => {},
    onError = () => {}
  } = {}) {
    this.targetSampleRate = targetSampleRate;
    this.frameSamples = frameSamples;
    this.onFrame = onFrame;
    this.onError = onError;

    this.mediaStream = null;
    this.audioContext = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.scriptNode = null;
    this.isCapturing = false;
  }

  async start({ deviceId = null } = {}) {
    if (this.isCapturing) return true;

    const mediaDevices = globalThis.navigator?.mediaDevices;
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!mediaDevices?.getUserMedia || !AudioCtx) {
      const msg = 'Browser Web Audio capture is not supported in this environment.';
      this.onError(new Error(msg));
      return false;
    }

    try {
      this.mediaStream = await mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(deviceId ? { deviceId: { exact: deviceId } } : {})
        }
      });

      this.audioContext = new AudioCtx({ sampleRate: this.targetSampleRate });
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }

      this.sourceNode = this.audioContext.createMediaStreamSource(this.mediaStream);

      if (this.audioContext.audioWorklet && globalThis.AudioWorkletNode) {
        await this.audioContext.audioWorklet.addModule('/worklets/pcm-capture-processor.js');
        this.workletNode = new globalThis.AudioWorkletNode(this.audioContext, 'pcm-capture-processor', {
          processorOptions: {
            targetSampleRate: this.targetSampleRate,
            frameSamples: this.frameSamples
          }
        });
        this.workletNode.port.onmessage = (ev) => {
          if (!this.isCapturing || !ev?.data) return;
          const bytes = new Uint8Array(ev.data);
          this.onFrame(uint8ArrayToBase64(bytes));
        };
        this.sourceNode.connect(this.workletNode);
      } else if (typeof this.audioContext.createScriptProcessor === 'function') {
        this.scriptNode = this.audioContext.createScriptProcessor(2048, 1, 1);
        this.scriptNode.onaudioprocess = (ev) => {
          if (!this.isCapturing) return;
          const channelData = ev.inputBuffer.getChannelData(0);
          const down = downsampleFloat32(channelData, this.audioContext.sampleRate, this.targetSampleRate);
          const pcm16 = float32ToPcm16(down);
          const bytes = new Uint8Array(pcm16.buffer);
          this.onFrame(uint8ArrayToBase64(bytes));
        };
        this.sourceNode.connect(this.scriptNode);
        this.scriptNode.connect(this.audioContext.destination);
      }

      this.isCapturing = true;
      return true;
    } catch (err) {
      await this.stop();
      this.onError(new Error(mapCaptureError(err)));
      return false;
    }
  }

  async stop() {
    this.isCapturing = false;
    if (this.workletNode) {
      try { this.workletNode.port.onmessage = null; this.workletNode.disconnect(); } catch { /* ignore */ }
      this.workletNode = null;
    }
    if (this.scriptNode) {
      try { this.scriptNode.onaudioprocess = null; this.scriptNode.disconnect(); } catch { /* ignore */ }
      this.scriptNode = null;
    }
    if (this.sourceNode) {
      try { this.sourceNode.disconnect(); } catch { /* ignore */ }
      this.sourceNode = null;
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
      this.mediaStream = null;
    }
    if (this.audioContext) {
      try { await this.audioContext.close(); } catch { /* ignore */ }
      this.audioContext = null;
    }
  }
}
