class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetSampleRate = options?.processorOptions?.targetSampleRate || 16000;
    this.frameSamples = options?.processorOptions?.frameSamples || 512;
    this.buffer = new Int16Array(this.frameSamples);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs?.[0]?.[0];
    if (!input || input.length === 0) return true;

    const ratio = sampleRate / this.targetSampleRate;
    for (let i = 0; i < input.length; i += ratio) {
      const idx = Math.min(input.length - 1, Math.floor(i));
      const clamped = Math.max(-1, Math.min(1, input[idx]));
      this.buffer[this.offset++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

      if (this.offset >= this.frameSamples) {
        const frameCopy = this.buffer.slice(0);
        this.port.postMessage(frameCopy.buffer, [frameCopy.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
