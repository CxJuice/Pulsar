const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('scKit', {
  presence: target => ipcRenderer.invoke('sc:presence', target),
  loginPresence: project => ipcRenderer.invoke('sc:presence-login', project),
  onPresence: callback => { const listener = (_event, state) => callback(state); ipcRenderer.on('sc:presence-state', listener); return () => ipcRenderer.removeListener('sc:presence-state', listener); },
  request: (action, payload = {}, requestId) => ipcRenderer.invoke('sc:request', action, payload, requestId),
  saveProjectArtifact: (projectId, filename) => ipcRenderer.invoke('sc:save-project-artifact', projectId, filename),
  cancelRequest: requestId => ipcRenderer.invoke('sc:request-cancel', requestId),
  connect: (token, remember, project) => ipcRenderer.invoke('sc:connect', token, remember, project),
  login: (project) => ipcRenderer.invoke('sc:login', project),
  disconnect: () => ipcRenderer.invoke('sc:disconnect'),
  lookupCambridge: query => ipcRenderer.invoke('sc:cambridge-lookup', query),
  openCambridgeOriginal: query => ipcRenderer.invoke('sc:cambridge-open-original', query),
  fetchCommunityTranslationCandidates: () => ipcRenderer.invoke('sc:community-translation-candidates'),
  fetchArchivedTranslationCandidates: () => ipcRenderer.invoke('sc:archived-translation-candidates'),
  auxCustomizationOverlay: state => ipcRenderer.send('sc:aux-customization-overlay', state),
  onAuxCustomizationAction: callback => { const listener = (_event, action) => callback(action); ipcRenderer.on('sc:aux-customization-action', listener); return () => ipcRenderer.removeListener('sc:aux-customization-action', listener); },
  translatorView: state => ipcRenderer.send('sc:translator-view', state),
  getTranslationSettings: () => ipcRenderer.invoke('sc:translation-settings:get'),
  getMcpSettings: () => ipcRenderer.invoke('sc:mcp-settings:get'),
  saveMcpSettings: settings => ipcRenderer.invoke('sc:mcp-settings:save', settings),
  copyText: text => ipcRenderer.invoke('sc:clipboard:write-text', text),
  reportMcpWorkspaceContext: context => ipcRenderer.send('sc:mcp-workspace-context', context),
  onMcpDraftUpdated: callback => { const listener = (_event, update) => callback(update); ipcRenderer.on('sc:mcp-draft-updated', listener); return () => ipcRenderer.removeListener('sc:mcp-draft-updated', listener); },
  onMcpRemoteSaved: callback => { const listener = (_event, update) => callback(update); ipcRenderer.on('sc:mcp-remote-saved', listener); return () => ipcRenderer.removeListener('sc:mcp-remote-saved', listener); },
  testProxy: proxy => ipcRenderer.invoke('sc:proxy-test', proxy),
  saveTranslationSettings: settings => ipcRenderer.invoke('sc:translation-settings:save', settings),
  saveTranslationSelection: selection => ipcRenderer.invoke('sc:translation-selection:save', selection),
  translateToChinese: (text, context, requestId) => ipcRenderer.invoke('sc:translate-to-chinese', text, context, requestId),
  cancelTranslation: requestId => ipcRenderer.invoke('sc:translate-cancel', requestId),
  openExternal: (url) => ipcRenderer.invoke('sc:external', url),
  exportData: (content, defaultName) => ipcRenderer.invoke('sc:export', content, defaultName),
  window: (action) => ipcRenderer.send('sc:window', action),
  onBeforeClose: (callback, cancelled) => {
    const prepare = (_event, id) => callback(id);
    const resume = (_event, id) => cancelled(id);
    ipcRenderer.on('sc:prepare-close', prepare);
    ipcRenderer.on('sc:close-cancelled', resume);
    return () => {
      ipcRenderer.removeListener('sc:prepare-close', prepare);
      ipcRenderer.removeListener('sc:close-cancelled', resume);
    };
  },
  closeResponse: (id, ok, message = '') => ipcRenderer.send('sc:close-response', { id, ok, message }),
  getBuildInfo: () => ipcRenderer.invoke('sc:build-info'),
  getAutoUpdateStatus: () => ipcRenderer.invoke('sc:update-status'),
  checkForUpdates: () => ipcRenderer.invoke('sc:update-check'),
  installUpdate: () => ipcRenderer.invoke('sc:update-install'),
  onAutoUpdateStatus: callback => { const listener = (_event, state) => callback(state); ipcRenderer.on('sc:update-state', listener); return () => ipcRenderer.removeListener('sc:update-state', listener); },
  onSessionRestored: callback => { const listener = (_event, result) => callback(result); ipcRenderer.on('sc:session-restored', listener); return () => ipcRenderer.removeListener('sc:session-restored', listener); },
});
