const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("kenwiseDesktop", Object.freeze({
  platform: process.platform,
  runtime: "electron",
  engineStatus: () => ipcRenderer.invoke("kenwise:engine-status"),
  getDesktopConfig: () => ipcRenderer.invoke("kenwise:desktop-config"),
  openConnectScreen: (opts) => ipcRenderer.invoke("kenwise:open-connect", opts ?? {}),
  testEngine: (url) => ipcRenderer.invoke("kenwise:test-engine", String(url ?? "")),
  pairAndConnectRemote: (payload) => ipcRenderer.invoke("kenwise:pair-remote", payload ?? {}),
  switchToLocal: () => ipcRenderer.invoke("kenwise:switch-local"),
  reconnect: () => ipcRenderer.invoke("kenwise:reconnect"),
  toggleLocalNode: (payload) => ipcRenderer.invoke("kenwise:toggle-node", payload ?? {}),
  toggleBackgroundService: (enabled) => ipcRenderer.invoke("kenwise:toggle-background-service", Boolean(enabled)),
  notifyApproval: (payload) => ipcRenderer.invoke("kenwise:notify-approval", {
    approvalId: String(payload?.approvalId ?? ""),
    title: String(payload?.title ?? ""),
    summary: String(payload?.summary ?? ""),
  }),
  onFocusApproval: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, approvalId) => handler(approvalId);
    ipcRenderer.on("kenwise:focus-approval", listener);
    return () => ipcRenderer.removeListener("kenwise:focus-approval", listener);
  },
  onConnectLink: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, link) => handler(link);
    ipcRenderer.on("kenwise:connect-link", listener);
    return () => ipcRenderer.removeListener("kenwise:connect-link", listener);
  },
}));
