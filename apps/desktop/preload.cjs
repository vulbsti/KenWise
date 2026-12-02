const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("kenwiseDesktop", Object.freeze({
  platform: process.platform,
  runtime: "electron",
}));
