import { isTrustedAppUrl } from '../shared/channels.js';

const ALLOWED_MEDIA_PERMISSIONS = new Set(['media', 'audioCapture', 'speaker-selection']);

/**
 * Configures Electron session permission handlers so microphone/media access
 * is strictly restricted to the trusted F.R.I.D.A.Y. application origin.
 * Reuses Chromium media-device enumeration & AudioContext.setSinkId rather than
 * introducing unnecessary native WASAPI bindings.
 */
export function configureMediaPermissions({ sessionApi, getTrustedOrigins }) {
  if (!sessionApi) return;

  sessionApi.setPermissionCheckHandler?.((_webContents, permission, requestingOrigin) => {
    if (!ALLOWED_MEDIA_PERMISSIONS.has(permission)) return false;
    return isTrustedAppUrl(requestingOrigin, getTrustedOrigins());
  });

  sessionApi.setPermissionRequestHandler?.((webContents, permission, callback) => {
    const currentUrl = webContents?.getURL?.() || '';
    const allowed = ALLOWED_MEDIA_PERMISSIONS.has(permission)
      && isTrustedAppUrl(currentUrl, getTrustedOrigins());
    callback(allowed);
  });
}
