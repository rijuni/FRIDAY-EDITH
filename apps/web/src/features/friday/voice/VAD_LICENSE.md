# Local Voice Activity Detection (VAD) Model & Runtime Licensing

Phase 4.4 performs all Voice Activity Detection locally in the client browser so idle microphone audio and silence are never uploaded to cloud speech providers.

## Components & Licenses

- **Silero VAD v5 (`silero_vad_v5.onnx`)**:
  - Source package: `@ricky0123/vad-web` (`^0.0.31`)
  - Model license: **MIT License** (Silero Team)
  - Input contract: 16 kHz mono float32 normalized audio frames of `512` samples (`32 ms`), preceded by a `64`-sample rolling context tail (`576` samples total per inference pass), with persistent LSTM state tensor `state` (`[2, 1, 128]`) and sample rate scalar tensor `sr` (`16000`).
- **ONNX Runtime Web (`onnxruntime-web`)**:
  - Runtime license: **MIT License** (Microsoft Corporation)
  - Execution provider: WebAssembly (`wasm`) loaded strictly from local origin (`/vad/`), with single-threaded fallback safety and zero external CDN requests.
- **`@ricky0123/vad-web`**:
  - License: **ISC License**

## Non-Silero Fallback Disclosure

If WebAssembly / ONNX Runtime initialization fails in a restricted browser environment and fallback is enabled, Friday switches explicitly to `energy_fallback` (`EnergyFallbackVad`) and exposes `vadBackend: 'energy_fallback'` plus `vadFallbackReason` in voice store state. The energy/ZCR detector never impersonates Silero VAD.
