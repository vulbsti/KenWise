const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("kenwiseDesktop", Object.freeze({
  platform: process.platform,
  runtime: "electron",
  engineStatus: () => ipcRenderer.invoke("kenwise:engine-status"),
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
}));
