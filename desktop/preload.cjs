const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bridge", {
  platform: process.platform,
  agents: () => ipcRenderer.invoke("agents:list"),
  listSessions: () => ipcRenderer.invoke("sessions:list"),
  preview: (filePath, format) => ipcRenderer.invoke("session:preview", filePath, format),
  switchSession: (sourcePath, target, cwd) =>
    ipcRenderer.invoke("session:switch", sourcePath, target, cwd),
  openTerminal: (target, sessionId, cwd) =>
    ipcRenderer.invoke("session:open-terminal", target, sessionId, cwd),
  openApp: (target, sessionId, claudeLocalId) =>
    ipcRenderer.invoke("session:open-app", target, sessionId, claudeLocalId),
  reveal: (filePath) => ipcRenderer.invoke("shell:reveal", filePath),
  getPref: (key) => ipcRenderer.invoke("prefs:get", key),
  setPref: (key, value) => ipcRenderer.invoke("prefs:set", key, value),
});
