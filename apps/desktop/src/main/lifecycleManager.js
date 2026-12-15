import { DESKTOP_CHANNELS } from '../shared/channels.js';

/**
 * Coordinates single-instance lock, renderer crash recovery, and clean
 * deterministic shutdown (stopping mic/playback/WS/VAD/AudioContext, shortcuts,
 * local server, and tray resources).
 */
export class LifecycleManager {
  constructor({
    appApi,
    windowManager,
    trayManager,
    shortcutManager,
    getLocalServer = () => null,
    cleanupTimeoutMs = 1500
  }) {
    this.appApi = appApi;
    this.windowManager = windowManager;
    this.trayManager = trayManager;
    this.shortcutManager = shortcutManager;
    this.getLocalServer = getLocalServer;
    this.cleanupTimeoutMs = cleanupTimeoutMs;

    this.quitting = false;
    this.cleanupComplete = false;
    this._ackResolver = null;
  }

  isQuitting() {
    return this.quitting;
  }

  acquireSingleInstanceLock() {
    if (typeof this.appApi?.requestSingleInstanceLock !== 'function') return true;
    const gotLock = this.appApi.requestSingleInstanceLock();
    if (!gotLock) {
      this.appApi.quit?.();
      return false;
    }
    this.appApi.on?.('second-instance', () => {
      this.windowManager?.showAndFocus?.();
    });
    return true;
  }

  requestQuit() {
    if (this.quitting) return;
    this.appApi?.quit?.();
  }

  notifyRendererCleanupAck() {
    if (this._ackResolver) {
      const resolve = this._ackResolver;
      this._ackResolver = null;
      resolve();
    }
  }

  handleRendererCrash() {
    // Immediately ensure tray no longer reports an active mic/session after renderer crash
    this.trayManager?.updateState?.({
      voiceState: 'IDLE',
      isConnected: false,
      isCapturingAudio: false,
      isContinuousModeActive: false
    });
    this.shortcutManager?.unregister?.();
  }

  async shutdown() {
    if (this.cleanupComplete) return;
    this.quitting = true;

    // 1. Ask renderer to stop microphone capture, playback, WS, VAD, and AudioContexts
    const sent = this.windowManager?.sendToRenderer?.(DESKTOP_CHANNELS.APP_BEFORE_QUIT, { reason: 'app_quit' });
    if (sent) {
      await new Promise((resolve) => {
        this._ackResolver = resolve;
        const timer = setTimeout(() => {
          if (this._ackResolver === resolve) {
            this._ackResolver = null;
            resolve();
          }
        }, this.cleanupTimeoutMs);
        timer.unref?.();
      });
    }

    // 2. Tear down native desktop resources cleanly
    this.shortcutManager?.destroy?.();
    this.trayManager?.destroy?.();
    this.windowManager?.destroy?.();

    const localServer = this.getLocalServer?.();
    if (localServer && typeof localServer.close === 'function') {
      try {
        await localServer.close();
      } catch {
        // ignore close errors
      }
    }

    this.cleanupComplete = true;
  }
}
