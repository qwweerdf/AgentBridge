// AgentBridge desktop (Electron main process).
import { app, BrowserWindow, ipcMain, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "../dist/bridge-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: "#07080b",
    title: "AgentBridge",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // Dev-only screenshot hook: BRIDGE_SHOT=/path/out.png [BRIDGE_SHOT_CLICK=1]
  if (process.env.BRIDGE_SHOT) {
    win.webContents.on("console-message", (_e, _level, message) => console.log("[renderer]", message));
    win.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        try {
          const pick = process.env.BRIDGE_SHOT_CLICK;
          if (pick) {
            const sel =
              pick === "1"
                ? "document.querySelector('.session')"
                : `[...document.querySelectorAll('.session')].find(b => b.dataset.path.includes(${JSON.stringify(pick)}))`;
            await win.webContents.executeJavaScript(
              `(${sel})?.click(); new Promise(r => setTimeout(r, 1800));`,
            );
          }
          if (process.env.BRIDGE_SHOT_SWITCH) {
            await win.webContents.executeJavaScript(
              `document.querySelector('#switch-btn')?.click(); new Promise(r => setTimeout(r, 900));`,
            );
            if (process.env.BRIDGE_SHOT_SWITCH === "confirm") {
              await win.webContents.executeJavaScript(
                `document.querySelector('[data-confirm-switch]')?.click(); new Promise(r => setTimeout(r, 3500));`,
              );
            }
          }
          if (process.env.BRIDGE_SHOT_EVAL) {
            await win.webContents.executeJavaScript(process.env.BRIDGE_SHOT_EVAL);
            await new Promise((r) => setTimeout(r, 400));
          }
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.BRIDGE_SHOT, img.toPNG());
        } catch (e) {
          console.error("BRIDGE_SHOT failed:", e);
        }
        app.quit();
      }, 2200);
    });
  }
}

ipcMain.handle("agents:list", () => core.AGENTS);
ipcMain.handle("sessions:list", () => core.discoverAll());
ipcMain.handle("session:preview", (_e, filePath, format) => core.previewSession(filePath, format, 200));
ipcMain.handle("session:switch", (_e, sourcePath, target, cwd) => core.switchTo(sourcePath, target, cwd));
ipcMain.handle("session:open-terminal", (_e, target, sessionId, cwd) =>
  core.openInTerminal(target, sessionId, cwd),
);
ipcMain.handle("session:open-app", (_e, target, sessionId, claudeLocalId) =>
  core.openInApp(target, sessionId, claudeLocalId),
);
const prefsFile = () => path.join(app.getPath("userData"), "prefs.json");
ipcMain.handle("prefs:get", (_e, key) => {
  try {
    return JSON.parse(fs.readFileSync(prefsFile(), "utf8"))[key];
  } catch {
    return undefined;
  }
});
ipcMain.handle("prefs:set", (_e, key, value) => {
  try {
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(prefsFile(), "utf8"));
    } catch {
      // no prefs yet
    }
    data[key] = value;
    fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
    fs.writeFileSync(prefsFile(), JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
});
ipcMain.handle("shell:reveal", (_e, filePath) => {
  shell.showItemInFolder(filePath);
});

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
