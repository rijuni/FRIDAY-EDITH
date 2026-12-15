import fs from 'fs';
import path from 'path';
import {
  DEFAULT_DESKTOP_SETTINGS,
  validateDesktopSettingsUpdate
} from '../shared/channels.js';

/**
 * Validated local persistence for Windows desktop host boot preferences
 * (closeToTray, startMinimized, globalPttShortcut, pttMode) inside Electron userData.
 * Never stores auth tokens, JWTs, or provider API keys.
 */
export class DesktopSettingsStore {
  constructor({ filePath }) {
    this.filePath = filePath;
    this.settings = { ...DEFAULT_DESKTOP_SETTINGS };
    this._load();
  }

  _load() {
    try {
      if (!this.filePath || !fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const sanitized = {};
      if (parsed && typeof parsed === 'object') {
        for (const key of Object.keys(DEFAULT_DESKTOP_SETTINGS)) {
          if (parsed[key] !== undefined) sanitized[key] = parsed[key];
        }
      }
      const validated = validateDesktopSettingsUpdate(sanitized);
      this.settings = { ...DEFAULT_DESKTOP_SETTINGS, ...validated };
    } catch {
      this.settings = { ...DEFAULT_DESKTOP_SETTINGS };
    }
  }

  getAll() {
    return { ...this.settings };
  }

  update(partial) {
    const validated = validateDesktopSettingsUpdate(partial);
    const next = { ...this.settings, ...validated };
    this.settings = next;
    this._save();
    return { ...this.settings };
  }

  _save() {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.settings, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }
}
