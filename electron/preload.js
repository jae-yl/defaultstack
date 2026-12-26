'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function createSubscription(channel, callback) {
  if (typeof callback !== 'function') {
    return () => {};
  }
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('electronAPI', {
  onTempsUpdate: (callback) => createSubscription('temps-update', callback),
  getTemps: () => ipcRenderer.invoke('temps-get'),
  layout: {
    getDividers: () => ipcRenderer.invoke('layout:get-dividers'),
    onDividersUpdate: (callback) =>
      createSubscription('layout:dividers-update', callback),
    dragStart: () => ipcRenderer.send('layout:drag-start'),
    setDivider: (dividerIndex, targetY) =>
      ipcRenderer.send('layout:set-divider', dividerIndex, targetY),
    dragEnd: () => ipcRenderer.send('layout:drag-end'),
    nudge: (dividerIndex, deltaY) =>
      ipcRenderer.invoke('layout:nudge', dividerIndex, deltaY),
    reset: () => ipcRenderer.send('layout:reset'),
  },
  spotify: {
    getState: () => ipcRenderer.invoke('spotify:get-state'),
    setTab: (tab) => ipcRenderer.invoke('spotify:set-tab', tab),
    webAction: (action) => ipcRenderer.invoke('spotify:web-action', action),
    getCurrentTrack: () => ipcRenderer.invoke('spotify:get-current-track'),
    getTrackById: (trackId) => ipcRenderer.invoke('spotify:get-track-by-id', trackId),
    launch: () => ipcRenderer.invoke('spotify:launch'),
    connect: (clientId) => ipcRenderer.invoke('spotify:connect', clientId),
    disconnect: () => ipcRenderer.invoke('spotify:disconnect'),
    getAccessToken: () => ipcRenderer.invoke('spotify:get-access-token'),
    registerDevice: (deviceId) =>
      ipcRenderer.invoke('spotify:register-device', deviceId),
    syncSdkState: (snapshot) =>
      ipcRenderer.send('spotify:sync-sdk-state', snapshot),
    saveVolume: (percent) =>
      ipcRenderer.send('spotify:save-volume', percent),
    command: (action, payload) =>
      ipcRenderer.invoke('spotify:command', action, payload),
    getPlaylists: () => ipcRenderer.invoke('spotify:get-playlists'),
    getPlaylistTracks: (playlistId) =>
      ipcRenderer.invoke('spotify:get-playlist-tracks', playlistId),
    search: (query) => ipcRenderer.invoke('spotify:search', query),
    getQueue: () => ipcRenderer.invoke('spotify:get-queue'),
    onStateUpdate: (callback) =>
      createSubscription('spotify:state-update', callback),
  },
  jam: {
    getState: () => ipcRenderer.invoke('jam:get-state'),
    configure: (config) => ipcRenderer.invoke('jam:configure', config),
    join: () => ipcRenderer.invoke('jam:join'),
    leave: () => ipcRenderer.invoke('jam:leave'),
    action: (action, payload) =>
      ipcRenderer.invoke('jam:action', action, payload),
    onStateUpdate: (callback) =>
      createSubscription('jam:state-update', callback),
  },
  screenPicker: {
    getSources: () => ipcRenderer.invoke('screen-picker:get-sources'),
    select: (choice) => ipcRenderer.invoke('screen-picker:select', choice),
    cancel: () => ipcRenderer.invoke('screen-picker:cancel'),
  },
});
