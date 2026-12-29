const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bridge", {
  platform: process.platform,
  agents: () => ipcRenderer.invoke("agents:list"),
  listSessions: () => ipcRenderer.invoke("sessions:list"),
  preview: (filePath, format) => ipcRenderer.invoke("session:preview", filePath, format),
  switchSession: (sourcePath, target, cwd) =>
    ipcRenderer.invoke("session:switch", sourcePath, target, cwd),
  reveal: (filePath) => ipcRenderer.invoke("shell:reveal", filePath),
});
