'use strict';

const { webFrame } = require('electron');

const DISCORD_HOST_RE = /(^|\.)discord(?:app)?\.com$/i;

function installDiscordDisplayMediaAudioPatch() {
  if (typeof window === 'undefined' || !DISCORD_HOST_RE.test(window.location.hostname)) {
    return;
  }

  const patchSource = `(() => {
    if (window.__dsDisplayMediaAudioPatched) return;
    const mediaDevices = navigator && navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getDisplayMedia !== 'function') return;

    window.__dsDisplayMediaAudioPatched = true;
    const origGetDisplayMedia = mediaDevices.getDisplayMedia.bind(mediaDevices);
    const defaultAudioConstraints = {
      autoGainControl: false,
      echoCancellation: false,
      noiseSuppression: false,
    };

    mediaDevices.getDisplayMedia = async function (constraints) {
      const opts =
        constraints && typeof constraints === 'object'
          ? { ...constraints }
          : { video: true };

      if (
        opts.audio === undefined ||
        opts.audio === false ||
        opts.audio === true
      ) {
        opts.audio = { ...defaultAudioConstraints };
      }

      try {
        return await origGetDisplayMedia(opts);
      } catch (err) {
        const name = err && err.name;
        const isCancel = name === 'NotAllowedError' || name === 'AbortError';
        if (!isCancel && opts.audio) {
          return origGetDisplayMedia({ ...opts, audio: false });
        }
        throw err;
      }
    };
  })();`;

  try {
    webFrame.executeJavaScript(patchSource, false).catch(() => {});
  } catch {
    // Non-fatal
  }
}

installDiscordDisplayMediaAudioPatch();
