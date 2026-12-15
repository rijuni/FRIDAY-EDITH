export const DEFAULT_GLOBAL_PTT_SHORTCUT = 'CommandOrControl+Shift+Space';

export const GLOBAL_PTT_SHORTCUT_RE =
  /^(?:(?:CommandOrControl|Control|Ctrl|Alt|Option|Shift|Super|Meta)\+){1,3}(?:Space|Tab|Enter|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|F[1-9]|F1[0-9]|F2[0-4]|[A-Z0-9]|[\[\]\\;',./`=-])$/;

export const DESKTOP_CHANNELS = Object.freeze({
  GET_INFO: 'desktop:get-info',
  GET_SETTINGS: 'desktop:get-settings',
  UPDATE_SETTINGS: 'desktop:update-settings',
  WINDOW_CONTROL: 'desktop:window-control',
  VOICE_STATE_SYNC: 'desktop:voice-state-sync',
  PTT_EVENT: 'desktop:ptt-event',
  TRAY_COMMAND: 'desktop:tray-command',
  SHORTCUT_STATUS: 'desktop:shortcut-status',
  APP_BEFORE_QUIT: 'desktop:app-before-quit',
  CLEANUP_ACK: 'desktop:cleanup-ack'
});

export const ALLOWED_INVOKE_CHANNELS = new Set([
  DESKTOP_CHANNELS.GET_INFO,
  DESKTOP_CHANNELS.GET_SETTINGS,
  DESKTOP_CHANNELS.UPDATE_SETTINGS,
  DESKTOP_CHANNELS.WINDOW_CONTROL
]);

export const ALLOWED_SEND_CHANNELS = new Set([
  DESKTOP_CHANNELS.VOICE_STATE_SYNC,
  DESKTOP_CHANNELS.CLEANUP_ACK
]);

export const ALLOWED_LISTEN_CHANNELS = new Set([
  DESKTOP_CHANNELS.PTT_EVENT,
  DESKTOP_CHANNELS.TRAY_COMMAND,
  DESKTOP_CHANNELS.SHORTCUT_STATUS,
  DESKTOP_CHANNELS.APP_BEFORE_QUIT
]);

export const VALID_WINDOW_ACTIONS = new Set(['show', 'hide', 'minimize', 'quit']);
export const VALID_PTT_MODES = new Set(['hold', 'toggle']);
export const VALID_VOICE_STATES = new Set([
  'IDLE',
  'WAKE_WORD_DETECTED',
  'LISTENING',
  'PROCESSING',
  'THINKING',
  'SPEAKING',
  'INTERRUPTED',
  'ERROR'
]);

export const DEFAULT_DESKTOP_SETTINGS = Object.freeze({
  globalPttShortcut: DEFAULT_GLOBAL_PTT_SHORTCUT,
  pttMode: 'hold',
  closeToTray: true,
  startMinimized: false
});

export function isValidShortcutAccelerator(value) {
  return typeof value === 'string' && value.length >= 3 && value.length <= 80 && GLOBAL_PTT_SHORTCUT_RE.test(value);
}

export function validateDesktopSettingsUpdate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Desktop settings update must be a plain object.');
  }
  const allowedKeys = new Set(['globalPttShortcut', 'pttMode', 'closeToTray', 'startMinimized']);
  const out = {};

  for (const [key, val] of Object.entries(input)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unsupported desktop setting key: ${key}`);
    }
    if (key === 'globalPttShortcut') {
      if (!isValidShortcutAccelerator(val)) {
        throw new Error('Invalid global PTT shortcut accelerator.');
      }
      out.globalPttShortcut = val;
    } else if (key === 'pttMode') {
      if (!VALID_PTT_MODES.has(val)) {
        throw new Error('pttMode must be "hold" or "toggle".');
      }
      out.pttMode = val;
    } else if (key === 'closeToTray' || key === 'startMinimized') {
      if (typeof val !== 'boolean') {
        throw new Error(`${key} must be a boolean.`);
      }
      out[key] = val;
    }
  }

  return out;
}

export function validateWindowControlAction(action) {
  if (typeof action !== 'string' || !VALID_WINDOW_ACTIONS.has(action)) {
    throw new Error('Unsupported window control action.');
  }
  return action;
}

export function validateVoiceStateSync(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Voice state sync payload must be an object.');
  }
  const voiceState = typeof payload.voiceState === 'string' && VALID_VOICE_STATES.has(payload.voiceState)
    ? payload.voiceState
    : 'IDLE';
  return {
    voiceState,
    isConnected: Boolean(payload.isConnected),
    isCapturingAudio: Boolean(payload.isCapturingAudio),
    isContinuousModeActive: Boolean(payload.isContinuousModeActive),
    pttMode: VALID_PTT_MODES.has(payload.pttMode) ? payload.pttMode : 'hold'
  };
}

export function isTrustedAppUrl(rawUrl, trustedOrigins = []) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return trustedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}
