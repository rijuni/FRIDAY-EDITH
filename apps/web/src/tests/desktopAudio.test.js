import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'module';
import path from 'path';
import esbuild from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  WebAudioCaptureManager,
  enumerateAudioDevices,
  watchAudioDeviceChanges
} from '../features/friday/voice/webAudioCapture.js';
import { useVoiceStore } from '../stores/voiceStore.js';
import { useAuthStore } from '../stores/authStore.js';

async function loadJsxComponent(componentRelPath, exportName) {
  const entryPath = path.resolve(import.meta.dirname, '..', componentRelPath);
  const result = await esbuild.build({
    entryPoints: [entryPath],
    write: false,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react', 'zustand']
  });

  const virtualFilename = path.join(import.meta.dirname, `${exportName}.virtual.cjs`);
  const mod = new Module(virtualFilename);
  mod.filename = virtualFilename;
  mod.paths = Module._nodeModulePaths(import.meta.dirname);
  mod._compile(result.outputFiles[0].text, virtualFilename);
  return mod.exports[exportName];
}

describe('Phase 4.5 Audio Devices, Global PTT & Desktop Bridge Integration', () => {
  it('enumerates audio input/output devices, handles devicechange, and falls back when preferred mic is missing', async () => {
    let deviceChangeCb = null;
    const fakeMediaDevices = {
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'mic-1', label: 'Studio USB Mic' },
        { kind: 'audioinput', deviceId: 'mic-2', label: '' },
        { kind: 'audiooutput', deviceId: 'spk-1', label: 'Desktop Speakers' }
      ],
      addEventListener: (ev, fn) => { if (ev === 'devicechange') deviceChangeCb = fn; },
      removeEventListener: () => { deviceChangeCb = null; }
    };

    const { inputs, outputs } = await enumerateAudioDevices(fakeMediaDevices);
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0].label, 'Studio USB Mic');
    assert.equal(inputs[1].label, 'Microphone 2');
    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].label, 'Desktop Speakers');

    let changedCount = 0;
    const unsub = watchAudioDeviceChanges(() => { changedCount += 1; }, fakeMediaDevices);
    deviceChangeCb();
    assert.equal(changedCount, 1);
    unsub();
    assert.equal(deviceChangeCb, null);

    // Missing preferred device triggers clean fallback to default instead of crashing
    const prevNav = globalThis.navigator;
    const prevAudioCtx = globalThis.AudioContext;
    const prevWorklet = globalThis.AudioWorkletNode;
    let fallbackSeen = null;
    let capturedConstraints = [];

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getSupportedConstraints: () => ({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }),
          getUserMedia: async ({ audio }) => {
            capturedConstraints.push(audio);
            if (audio.deviceId?.exact === 'missing-mic') {
              const err = new Error('Device not found');
              err.name = 'OverconstrainedError';
              throw err;
            }
            const track = { readyState: 'live', getSettings: () => ({ echoCancellation: true }), stop() {} };
            return { getAudioTracks: () => [track], getTracks: () => [track] };
          }
        }
      }
    });
    globalThis.AudioContext = class {
      constructor() {
        this.state = 'running';
        this.sampleRate = 16000;
        this.audioWorklet = { addModule: async () => {} };
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      async close() {}
    };
    globalThis.AudioWorkletNode = class {
      constructor() { this.port = { onmessage: null }; }
      disconnect() {}
    };

    try {
      const cap = new WebAudioCaptureManager({
        onDeviceFallback: (info) => { fallbackSeen = info; }
      });
      const ok = await cap.start({ deviceId: 'missing-mic' });
      assert.equal(ok, true);
      assert.equal(capturedConstraints.length, 2);
      assert.equal(capturedConstraints[1].deviceId, undefined);
      assert.match(fallbackSeen.reason, /system default/i);
      await cap.stop();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
      globalThis.AudioContext = prevAudioCtx;
      globalThis.AudioWorkletNode = prevWorklet;
    }
  });

  it('useVoiceStore handles desktop PTT hold/toggle, tray state sync, disconnected device fallback, and quit ack', async () => {
    useVoiceStore.getState().resetVoiceStore();

    const listeners = {};
    const syncedStates = [];
    let quitAcked = false;
    let mockWs = null;
    let captureStartCount = 0;
    let captureStopCount = 0;

    const fakeBridge = {
      isDesktop: true,
      platform: 'win32',
      getInfo: async () => ({
        isDesktop: true,
        shortcutStatus: { registered: true, accelerator: 'CommandOrControl+Shift+Space', error: null }
      }),
      updateSettings: async (u) => ({ settings: u, shortcutStatus: { registered: true, accelerator: u.globalPttShortcut || 'CommandOrControl+Shift+Space', error: null } }),
      syncVoiceState: (s) => syncedStates.push(s),
      ackQuitCleanup: () => { quitAcked = true; },
      onPttEvent: (fn) => { listeners.ptt = fn; return () => { delete listeners.ptt; }; },
      onTrayCommand: (fn) => { listeners.tray = fn; return () => { delete listeners.tray; }; },
      onShortcutStatus: (fn) => { listeners.shortcut = fn; return () => { delete listeners.shortcut; }; },
      onBeforeQuit: (fn) => { listeners.quit = fn; return () => { delete listeners.quit; }; }
    };

    const mockCapture = {
      isCapturing: false,
      getAudioProcessingStatus: () => ({ echoCancellationActive: true }),
      async start() { this.isCapturing = true; captureStartCount += 1; return true; },
      async stop() { this.isCapturing = false; captureStopCount += 1; }
    };

    const mockPlayback = {
      isPlaying: false,
      audioContext: { setSinkId: async () => {} },
      beginTurn() {},
      stop() { return 0; },
      async destroy() {}
    };

    useVoiceStore.getState().bindDesktopBridge({
      bridge: fakeBridge,
      getActiveConversationId: () => 'conv-desktop-1'
    });
    assert.equal(useVoiceStore.getState().isDesktopApp, true);

    await useVoiceStore.getState().connectVoiceSession({
      conversationId: 'conv-desktop-1',
      captureManager: mockCapture,
      playbackScheduler: mockPlayback,
      createSocket: () => {
        mockWs = {
          readyState: 1,
          sent: [],
          listeners: {},
          addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
          emit(ev, payload) { (this.listeners[ev] || []).forEach((fn) => fn(payload)); },
          send(raw) { this.sent.push(JSON.parse(raw)); },
          close() { this.readyState = 3; }
        };
        return mockWs;
      }
    });

    // Global PTT hold press starts once; repeated start does not create duplicate turn
    await useVoiceStore.getState().handleDesktopPttEvent({ action: 'start' });
    await useVoiceStore.getState().handleDesktopPttEvent({ action: 'start' });
    assert.equal(captureStartCount, 1);
    assert.equal(useVoiceStore.getState().isPttActive, true);
    assert.equal(syncedStates.some((s) => s.isCapturingAudio === true), true);

    // Release stops capture & closes turn
    await useVoiceStore.getState().handleDesktopPttEvent({ action: 'stop' });
    assert.equal(captureStopCount, 1);
    assert.equal(useVoiceStore.getState().isPttActive, false);
    assert.equal(mockWs.sent.some((m) => m.type === 'turn.end'), true);

    // Device refresh detects missing preferred microphone & falls back cleanly
    useVoiceStore.setState({
      voiceSettings: { ...useVoiceStore.getState().voiceSettings, preferredInputDeviceId: 'usb-removed' }
    });
    await useVoiceStore.getState().refreshAudioDevices({
      mediaDevicesApi: {
        enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'default', label: 'Built-in Mic' }]
      }
    });
    assert.equal(useVoiceStore.getState().voiceSettings.preferredInputDeviceId, null);
    assert.match(useVoiceStore.getState().deviceFallbackNotice, /system default/i);

    // App quit triggers full cleanup & acknowledges main process
    await listeners.quit();
    assert.equal(quitAcked, true);
    assert.equal(useVoiceStore.getState().isConnected, false);

    useAuthStore.setState({ user: null, isAuthenticated: false });
    useVoiceStore.getState().resetVoiceStore();
  });

  it('FridaySettingsModal renders Voice & Audio Devices and Desktop PTT settings when inside Electron', async () => {
    const prevWindow = globalThis.window;
    globalThis.window = { fridayDesktop: { isDesktop: true } };
    try {
      useVoiceStore.setState({ isDesktopApp: true, shortcutStatus: { registered: true, accelerator: 'CommandOrControl+Shift+Space' } });
      const FridaySettingsModal = await loadJsxComponent(
        'features/friday/components/FridaySettingsModal.jsx',
        'FridaySettingsModal'
      );
      const html = renderToStaticMarkup(
        React.createElement(FridaySettingsModal, { isOpen: true, onClose: () => {} })
      );
      assert.match(html, /Voice &amp; Audio Devices/);
      assert.match(html, /Microphone \(Input\)/);
      assert.match(html, /Speaker \(Output\)/);
      assert.match(html, /Push-to-Talk Mode/);
      assert.match(html, /Windows Desktop &amp; Global PTT/);
      assert.match(html, /Minimize to Windows System Tray/);
    } finally {
      globalThis.window = prevWindow;
      useVoiceStore.getState().resetVoiceStore();
    }
  });
});
