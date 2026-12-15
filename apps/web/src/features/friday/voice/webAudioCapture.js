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
 * Queries browser constraint support and reports actual active audio processing
 * flags returned by MediaStreamTrack.getSettings(). Does not assume browser AEC
 * guarantees 100% echo removal across all devices.
 */
export function buildAudioConstraints({
  deviceId = null,
  echoCancellation = true,
  noiseSuppression = true,
  autoGainControl = true,
  supportedConstraints = null
} = {}) {
  const supported = supportedConstraints
    || globalThis.navigator?.mediaDevices?.getSupportedConstraints?.()
    || { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

  const constraints = {};
  if (supported.echoCancellation !== false) constraints.echoCancellation = Boolean(echoCancellation);
  if (supported.noiseSuppression !== false) constraints.noiseSuppression = Boolean(noiseSuppression);
  if (supported.autoGainControl !== false) constraints.autoGainControl = Boolean(autoGainControl);
  if (deviceId) constraints.deviceId = { exact: deviceId };
  return { constraints, supported };
}

/**
 * Browser Web Audio microphone capture manager producing bounded 16 kHz Int16 PCM frames.
 * Emits raw Uint8Array frames to onRawFrame (for local VAD with zero unnecessary base64 work)
 * and base64 frames to onFrame when needed.
 */
export class WebAudioCaptureManager {
  constructor({
    targetSampleRate = 16000,
    frameSamples = 512,
    onFrame = null,
    onRawFrame = null,
    onAudioProcessingStatus = () => {},
    onDeviceLost = () => {},
    onError = () => {}
  } = {}) {
    this.targetSampleRate = targetSampleRate;
    this.frameSamples = frameSamples;
    this.onFrame = onFrame;
    this.onRawFrame = onRawFrame;
    this.onAudioProcessingStatus = onAudioProcessingStatus;
    this.onDeviceLost = onDeviceLost;
    this.onError = onError;

    this.mediaStream = null;
    this.audioContext = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.scriptNode = null;
    this.deviceChangeHandler = null;
    this.isCapturing = false;
    this.audioProcessingStatus = {
      echoCancellationSupported: true,
      echoCancellationActive: false,
      noiseSuppressionActive: false,
      autoGainControlActive: false
    };
  }

  getAudioProcessingStatus() {
    return { ...this.audioProcessingStatus };
  }

  async start({
    deviceId = null,
    echoCancellation = true,
    noiseSuppression = true,
    autoGainControl = true
  } = {}) {
    if (this.isCapturing) return true;

    const mediaDevices = globalThis.navigator?.mediaDevices;
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!mediaDevices?.getUserMedia || !AudioCtx) {
      const msg = 'Browser Web Audio capture is not supported in this environment.';
      this.onError(new Error(msg));
      return false;
    }

    try {
      const { constraints, supported } = buildAudioConstraints({
        deviceId,
        echoCancellation,
        noiseSuppression,
        autoGainControl
      });

      this.mediaStream = await mediaDevices.getUserMedia({ audio: constraints });

      const tracks = typeof this.mediaStream.getAudioTracks === 'function'
        ? this.mediaStream.getAudioTracks()
        : (this.mediaStream.getTracks?.() || []);
      const primaryTrack = tracks[0] || null;
      const trackSettings = primaryTrack?.getSettings?.() || {};

      this.audioProcessingStatus = {
        echoCancellationSupported: supported.echoCancellation !== false,
        echoCancellationActive: typeof trackSettings.echoCancellation === 'boolean'
          ? trackSettings.echoCancellation
          : Boolean(constraints.echoCancellation),
        noiseSuppressionActive: typeof trackSettings.noiseSuppression === 'boolean'
          ? trackSettings.noiseSuppression
          : Boolean(constraints.noiseSuppression),
        autoGainControlActive: typeof trackSettings.autoGainControl === 'boolean'
          ? trackSettings.autoGainControl
          : Boolean(constraints.autoGainControl)
      };
      this.onAudioProcessingStatus(this.getAudioProcessingStatus());

      if (primaryTrack) {
        primaryTrack.onended = () => {
          if (!this.isCapturing) return;
          this.stop().then(() => {
            const err = new Error('Microphone input device disconnected.');
            this.onDeviceLost(err);
            this.onError(err);
          });
        };
      }

      if (typeof mediaDevices.addEventListener === 'function') {
        this.deviceChangeHandler = () => {
          if (!this.isCapturing || !primaryTrack) return;
          if (primaryTrack.readyState === 'ended') {
            this.stop().then(() => {
              const err = new Error('Selected audio input device disappeared.');
              this.onDeviceLost(err);
              this.onError(err);
            });
          }
        };
        mediaDevices.addEventListener('devicechange', this.deviceChangeHandler);
      }

      this.audioContext = new AudioCtx({ sampleRate: this.targetSampleRate });
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }

      this.sourceNode = this.audioContext.createMediaStreamSource(this.mediaStream);

      const handlePcmBytes = (bytes) => {
        if (!this.isCapturing) return;
        if (this.onRawFrame) this.onRawFrame(bytes);
        if (this.onFrame) {
          this.onFrame(uint8ArrayToBase64(bytes), bytes);
        }
      };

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
          handlePcmBytes(new Uint8Array(ev.data));
        };
        this.sourceNode.connect(this.workletNode);
      } else if (typeof this.audioContext.createScriptProcessor === 'function') {
        this.scriptNode = this.audioContext.createScriptProcessor(2048, 1, 1);
        this.scriptNode.onaudioprocess = (ev) => {
          if (!this.isCapturing) return;
          const channelData = ev.inputBuffer.getChannelData(0);
          const down = downsampleFloat32(channelData, this.audioContext.sampleRate, this.targetSampleRate);
          const pcm16 = float32ToPcm16(down);
          handlePcmBytes(new Uint8Array(pcm16.buffer));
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
    const mediaDevices = globalThis.navigator?.mediaDevices;
    if (this.deviceChangeHandler && typeof mediaDevices?.removeEventListener === 'function') {
      try { mediaDevices.removeEventListener('devicechange', this.deviceChangeHandler); } catch { /* ignore */ }
      this.deviceChangeHandler = null;
    }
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
        try {
          track.onended = null;
          track.stop();
        } catch { /* ignore */ }
      }
      this.mediaStream = null;
    }
    if (this.audioContext) {
      try { await this.audioContext.close(); } catch { /* ignore */ }
      this.audioContext = null;
    }
  }
}
