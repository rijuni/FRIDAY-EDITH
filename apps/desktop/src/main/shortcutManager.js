import { spawn } from 'child_process';
import { DEFAULT_GLOBAL_PTT_SHORTCUT, isValidShortcutAccelerator } from '../shared/channels.js';

const VK_MAP = Object.freeze({
  COMMANDORCONTROL: 0x11,
  CONTROL: 0x11,
  CTRL: 0x11,
  ALT: 0x12,
  OPTION: 0x12,
  SHIFT: 0x10,
  SUPER: 0x5b,
  META: 0x5b,
  SPACE: 0x20,
  TAB: 0x09,
  ENTER: 0x0d,
  BACKSPACE: 0x08,
  DELETE: 0x2e,
  INSERT: 0x2d,
  HOME: 0x24,
  END: 0x23,
  PAGEUP: 0x21,
  PAGEDOWN: 0x22,
  UP: 0x26,
  DOWN: 0x28,
  LEFT: 0x25,
  RIGHT: 0x27,
  ';': 0xba,
  '=': 0xbb,
  ',': 0xbc,
  '-': 0xbd,
  '.': 0xbe,
  '/': 0xbf,
  '`': 0xc0,
  '[': 0xdb,
  '\\': 0xdc,
  ']': 0xdd,
  "'": 0xde
});

export function parseAcceleratorToVkCodes(accelerator) {
  if (typeof accelerator !== 'string') return [];
  const tokens = accelerator.split('+').map((t) => t.trim()).filter(Boolean);
  const vks = [];
  for (const tok of tokens) {
    const upper = tok.toUpperCase();
    if (VK_MAP[upper] !== undefined) {
      vks.push(VK_MAP[upper]);
    } else if (/^[A-Z0-9]$/.test(upper)) {
      vks.push(upper.charCodeAt(0));
    } else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(upper)) {
      const fNum = Number(upper.slice(1));
      vks.push(0x6f + fNum);
    }
  }
  return [...new Set(vks)];
}

/**
 * Scoped Windows key-release probe that ONLY queries GetAsyncKeyState for the exact
 * virtual-key codes of the registered PTT shortcut while a hold is active.
 * Never installs a global keyboard hook and never reads or logs unrelated keys.
 */
export function createWindowsKeyStateProbe() {
  if (process.platform !== 'win32') return null;

  let proc = null;
  let pendingQueue = [];
  let stdoutBuffer = '';
  let failed = false;

  const ensureProcess = () => {
    if (failed) return null;
    if (proc && !proc.killed) return proc;

    const psScript = [
      'Add-Type -TypeDefinition @"',
      'using System;using System.Runtime.InteropServices;',
      'public static class FridayKeyProbe {',
      '  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);',
      '  public static int AllDown(int[] vks) { foreach (int vk in vks) { if ((GetAsyncKeyState(vk) & 0x8000) == 0) return 0; } return 1; }',
      '}',
      '"@',
      'while (($line = [Console]::In.ReadLine()) -ne $null) {',
      '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
      '  $parts = $line.Split(",") | ForEach-Object { [int]$_ }',
      '  [Console]::Out.WriteLine([FridayKeyProbe]::AllDown($parts))',
      '}'
    ].join('\n');

    try {
      proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true
      });
    } catch {
      failed = true;
      return null;
    }

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let idx = stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuffer.slice(0, idx).trim();
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        const resolver = pendingQueue.shift();
        if (resolver) resolver(line === '1');
        idx = stdoutBuffer.indexOf('\n');
      }
    });

    const handleExit = () => {
      proc = null;
      while (pendingQueue.length > 0) {
        const resolver = pendingQueue.shift();
        resolver(false);
      }
    };
    proc.once('exit', handleExit);
    proc.once('error', () => {
      failed = true;
      handleExit();
    });

    return proc;
  };

  return {
    async areKeysDown(vkCodes) {
      if (!Array.isArray(vkCodes) || vkCodes.length === 0) return false;
      const p = ensureProcess();
      if (!p || !p.stdin?.writable) return false;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const idx = pendingQueue.indexOf(onResult);
          if (idx !== -1) pendingQueue.splice(idx, 1);
          resolve(false);
        }, 200);
        const onResult = (down) => {
          clearTimeout(timer);
          resolve(down);
        };
        pendingQueue.push(onResult);
        try {
          p.stdin.write(`${vkCodes.join(',')}\n`);
        } catch {
          clearTimeout(timer);
          const idx = pendingQueue.indexOf(onResult);
          if (idx !== -1) pendingQueue.splice(idx, 1);
          resolve(false);
        }
      });
    },
    destroy() {
      if (proc && !proc.killed) {
        try { proc.kill(); } catch { /* ignore */ }
      }
      proc = null;
      while (pendingQueue.length > 0) {
        pendingQueue.shift()(false);
      }
    }
  };
}

/**
 * Manages global Push-to-Talk shortcut registration, hold-to-talk key-release detection,
 * repeat-event suppression, conflict reporting, and clean lifecycle unregister.
 */
export class ShortcutManager {
  constructor({
    globalShortcutApi,
    keyStateProbe = null,
    pollIntervalMs = 25,
    repeatDebounceMs = 220,
    maxHoldMs = 30000,
    onPttEvent = () => {},
    onStatusChange = () => {}
  }) {
    this.globalShortcut = globalShortcutApi;
    this.keyStateProbe = keyStateProbe;
    this.pollIntervalMs = pollIntervalMs;
    this.repeatDebounceMs = repeatDebounceMs;
    this.maxHoldMs = maxHoldMs;
    this.onPttEvent = onPttEvent;
    this.onStatusChange = onStatusChange;

    this.activeShortcut = null;
    this.pttMode = 'hold';
    this.isHolding = false;
    this.lastPressAt = 0;
    this.releasePollTimer = null;
    this.maxHoldTimer = null;
    this.status = {
      registered: false,
      accelerator: DEFAULT_GLOBAL_PTT_SHORTCUT,
      error: null
    };
  }

  getStatus() {
    return { ...this.status };
  }

  setPttMode(mode) {
    const normalized = mode === 'toggle' ? 'toggle' : 'hold';
    if (this.pttMode !== normalized && this.isHolding) {
      this._releaseHold('mode_changed');
    }
    this.pttMode = normalized;
  }

  register(accelerator = DEFAULT_GLOBAL_PTT_SHORTCUT, pttMode = this.pttMode) {
    this.setPttMode(pttMode);

    if (!isValidShortcutAccelerator(accelerator)) {
      this.status = {
        registered: false,
        accelerator,
        error: `Invalid global shortcut format: "${accelerator}".`
      };
      this.onStatusChange(this.getStatus());
      return this.getStatus();
    }

    this.unregister();

    let registered = false;
    try {
      registered = Boolean(
        this.globalShortcut.register(accelerator, () => this._handleShortcutPressed())
      );
    } catch (err) {
      this.status = {
        registered: false,
        accelerator,
        error: err?.message || `Failed to register shortcut "${accelerator}".`
      };
      this.onStatusChange(this.getStatus());
      return this.getStatus();
    }

    if (!registered) {
      this.status = {
        registered: false,
        accelerator,
        error: `Shortcut "${accelerator}" is already in use by another application.`
      };
      this.onStatusChange(this.getStatus());
      return this.getStatus();
    }

    this.activeShortcut = accelerator;
    this.status = {
      registered: true,
      accelerator,
      error: null
    };
    this.onStatusChange(this.getStatus());
    return this.getStatus();
  }

  _handleShortcutPressed() {
    const now = Date.now();

    // Prevent OS key-repeat from spawning duplicate voice sessions
    if (this.pttMode === 'hold') {
      if (this.isHolding) {
        return;
      }
      if (now - this.lastPressAt < this.repeatDebounceMs) {
        return;
      }
      this.lastPressAt = now;
      this._beginHold();
      return;
    }

    // Toggle mode with key-repeat debounce
    if (now - this.lastPressAt < this.repeatDebounceMs) {
      return;
    }
    this.lastPressAt = now;
    this.onPttEvent({
      action: 'toggle',
      mode: 'toggle',
      accelerator: this.activeShortcut
    });
  }

  _beginHold() {
    this.isHolding = true;
    this.onPttEvent({
      action: 'start',
      mode: 'hold',
      accelerator: this.activeShortcut
    });

    const vks = parseAcceleratorToVkCodes(this.activeShortcut);
    if (!this.keyStateProbe || vks.length === 0) {
      // Fallback safety when key-state probing is unavailable: stop after maxHoldMs or next press
      this.maxHoldTimer = setTimeout(() => this._releaseHold('max_hold_timeout'), this.maxHoldMs);
      return;
    }

    let pollingInFlight = false;
    let consecutiveUpCount = 0;

    this.releasePollTimer = setInterval(async () => {
      if (!this.isHolding || pollingInFlight) return;
      pollingInFlight = true;
      try {
        const down = await this.keyStateProbe.areKeysDown(vks);
        if (!this.isHolding) return;
        if (!down) {
          consecutiveUpCount += 1;
          if (consecutiveUpCount >= 1) {
            this._releaseHold('key_released');
          }
        } else {
          consecutiveUpCount = 0;
        }
      } finally {
        pollingInFlight = false;
      }
    }, this.pollIntervalMs);

    this.maxHoldTimer = setTimeout(() => this._releaseHold('max_hold_timeout'), this.maxHoldMs);
  }

  _releaseHold(reason = 'key_released') {
    if (!this.isHolding) return;
    this.isHolding = false;
    if (this.releasePollTimer) {
      clearInterval(this.releasePollTimer);
      this.releasePollTimer = null;
    }
    if (this.maxHoldTimer) {
      clearTimeout(this.maxHoldTimer);
      this.maxHoldTimer = null;
    }
    this.onPttEvent({
      action: 'stop',
      mode: 'hold',
      reason,
      accelerator: this.activeShortcut
    });
  }

  unregister() {
    if (this.isHolding) {
      this._releaseHold('unregistered');
    }
    if (this.activeShortcut) {
      try {
        this.globalShortcut.unregister(this.activeShortcut);
      } catch {
        // ignore unregister errors
      }
      this.activeShortcut = null;
    }
  }

  destroy() {
    this.unregister();
    try {
      this.globalShortcut.unregisterAll?.();
    } catch {
      // ignore
    }
    this.keyStateProbe?.destroy?.();
  }
}
