'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = Object.freeze({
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

function subscribe(channel, handler) {
  if (typeof handler !== 'function') {
    throw new Error('Listener must be a function.');
  }
  const wrapped = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const desktopBridge = Object.freeze({
  isDesktop: true,
  platform: process.platform,
  getInfo: () => ipcRenderer.invoke(CHANNELS.GET_INFO),
  getSettings: () => ipcRenderer.invoke(CHANNELS.GET_SETTINGS),
  updateSettings: (updates) => ipcRenderer.invoke(CHANNELS.UPDATE_SETTINGS, updates),
  windowControl: (action) => ipcRenderer.invoke(CHANNELS.WINDOW_CONTROL, action),
  syncVoiceState: (state) => ipcRenderer.send(CHANNELS.VOICE_STATE_SYNC, state),
  ackQuitCleanup: () => ipcRenderer.send(CHANNELS.CLEANUP_ACK),
  onPttEvent: (handler) => subscribe(CHANNELS.PTT_EVENT, handler),
  onTrayCommand: (handler) => subscribe(CHANNELS.TRAY_COMMAND, handler),
  onShortcutStatus: (handler) => subscribe(CHANNELS.SHORTCUT_STATUS, handler),
  onBeforeQuit: (handler) => subscribe(CHANNELS.APP_BEFORE_QUIT, handler)
});

contextBridge.exposeInMainWorld('fridayDesktop', desktopBridge);
