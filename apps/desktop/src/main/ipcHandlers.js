import {
  DESKTOP_CHANNELS,
  isTrustedAppUrl,
  validateDesktopSettingsUpdate,
  validateVoiceStateSync,
  validateWindowControlAction
} from '../shared/channels.js';

export function assertTrustedIpcSender(event, getTrustedOrigins) {
  const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  if (!isTrustedAppUrl(senderUrl, getTrustedOrigins())) {
    throw new Error('Untrusted IPC sender origin.');
  }
}

/**
 * Registers strictly allowlisted, schema-validated IPC handlers between the
 * sandboxed renderer preload and Electron main-process managers.
 */
export function registerIpcHandlers({
  ipcMainApi,
  getTrustedOrigins,
  settingsStore,
  windowManager,
  trayManager,
  shortcutManager,
  lifecycleManager,
  appVersion = '2.1.0',
  platform = process.platform
}) {
  const safeHandle = (channel, handler) => {
    ipcMainApi.removeHandler?.(channel);
    ipcMainApi.handle(channel, async (event, ...args) => {
      assertTrustedIpcSender(event, getTrustedOrigins);
      return handler(event, ...args);
    });
  };

  safeHandle(DESKTOP_CHANNELS.GET_INFO, () => ({
    isDesktop: true,
    platform,
    appVersion,
    settings: settingsStore.getAll(),
    shortcutStatus: shortcutManager.getStatus()
  }));

  safeHandle(DESKTOP_CHANNELS.GET_SETTINGS, () => ({
    settings: settingsStore.getAll(),
    shortcutStatus: shortcutManager.getStatus()
  }));

  safeHandle(DESKTOP_CHANNELS.UPDATE_SETTINGS, (_event, rawUpdates) => {
    const validated = validateDesktopSettingsUpdate(rawUpdates);
    const prev = settingsStore.getAll();
    const next = settingsStore.update(validated);

    if (
      (validated.globalPttShortcut !== undefined && validated.globalPttShortcut !== prev.globalPttShortcut)
      || (validated.pttMode !== undefined && validated.pttMode !== prev.pttMode)
    ) {
      shortcutManager.register(next.globalPttShortcut, next.pttMode);
    }
    if (validated.pttMode !== undefined) {
      trayManager.updateState({ pttMode: next.pttMode });
    }

    return {
      settings: next,
      shortcutStatus: shortcutManager.getStatus()
    };
  });

  safeHandle(DESKTOP_CHANNELS.WINDOW_CONTROL, (_event, rawAction) => {
    const action = validateWindowControlAction(rawAction);
    if (action === 'show') return { ok: windowManager.showAndFocus() };
    if (action === 'hide') return { ok: windowManager.hide() };
    if (action === 'minimize') return { ok: windowManager.minimize() };
    if (action === 'quit') {
      lifecycleManager.requestQuit();
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMainApi.removeAllListeners?.(DESKTOP_CHANNELS.VOICE_STATE_SYNC);
  ipcMainApi.on(DESKTOP_CHANNELS.VOICE_STATE_SYNC, (event, rawPayload) => {
    try {
      assertTrustedIpcSender(event, getTrustedOrigins);
      const validated = validateVoiceStateSync(rawPayload);
      trayManager.updateState(validated);
    } catch {
      // Ignore malformed or untrusted state-sync messages
    }
  });

  ipcMainApi.removeAllListeners?.(DESKTOP_CHANNELS.CLEANUP_ACK);
  ipcMainApi.on(DESKTOP_CHANNELS.CLEANUP_ACK, (event) => {
    try {
      assertTrustedIpcSender(event, getTrustedOrigins);
      lifecycleManager.notifyRendererCleanupAck();
    } catch {
      // Ignore untrusted ack
    }
  });

  return () => {
    ipcMainApi.removeHandler?.(DESKTOP_CHANNELS.GET_INFO);
    ipcMainApi.removeHandler?.(DESKTOP_CHANNELS.GET_SETTINGS);
    ipcMainApi.removeHandler?.(DESKTOP_CHANNELS.UPDATE_SETTINGS);
    ipcMainApi.removeHandler?.(DESKTOP_CHANNELS.WINDOW_CONTROL);
    ipcMainApi.removeAllListeners?.(DESKTOP_CHANNELS.VOICE_STATE_SYNC);
    ipcMainApi.removeAllListeners?.(DESKTOP_CHANNELS.CLEANUP_ACK);
  };
}
