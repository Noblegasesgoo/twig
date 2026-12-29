/**
 * twig 桌面壳（Electron 主进程）
 *
 * 职责只做生命周期管理：以子进程方式启动 twig web 服务
 * （ELECTRON_RUN_AS_NODE 让 electron 二进制直接充当 node，零外部依赖），
 * 服务就绪后打开原生窗口加载看板；退出时回收子进程。
 * 所有业务逻辑仍在 twig 服务内，本文件不 import 任何业务代码。
 */
const { app, BrowserWindow, shell } = require("electron");
const { spawn } = require("node:child_process");
const { dirname, join } = require("node:path");
const http = require("node:http");

const TWIG_ROOT = join(dirname(__dirname)); // <repo>/desktop/main.cjs → 仓库根
const CLI = join(TWIG_ROOT, "dist", "cli.js");

let serverProcess = null; // 仅记录桌面端启动、退出时需回收的子进程
let readyPort = 8577;
let opening = false;
let quitting = false;
let mainWindow = null;

/** 探测静态首页，避免每次启动都扫描所有项目。能连接但不是看板时直接报告端口冲突。 */
function waitForServer(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const req = http.get({ host: "127.0.0.1", port, path: "/", timeout: 800 }, (res) => {
        const conflict = new Error(`端口 ${port} 未返回 twig 看板，请检查占用该端口的服务。`);
        res.on("error", reject);
        if (res.statusCode !== 200) {
          res.resume();
          return reject(conflict);
        }
        let page = "";
        res.on("data", chunk => {
          page += chunk;
          if (page.length > 65536) {
            reject(conflict);
            res.destroy();
          }
        });
        res.on("end", () => {
          // 兼容旧版看板，无需依赖特定版本号、标题文案或数据库状态。
          if (page.includes('id="file-project"') && page.includes('id="editor-save"') && page.includes('src="/js/main.js"')) {
            resolve(true);
          } else reject(conflict);
        });
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", () => {
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(tryOnce, 250);
      });
    };
    tryOnce();
  });
}

/** 启动 twig web 子进程；端口冲突时服务自己报错，窗口层提示。 */
function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "web", "--port", "8577", "--host", "127.0.0.1"], {
      cwd: TWIG_ROOT,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverProcess = child;
    let settled = false;
    const onData = (buf) => {
      const m = String(buf).match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m && !settled) {
        settled = true;
        resolve(Number(m[1]));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("exit", (code) => {
      if (serverProcess === child) {
        serverProcess = null;
        readyPort = 8577;
      }
      if (!settled) {
        settled = true;
        reject(new Error(`twig 服务进程退出（code=${code}）。请确认已执行 npm run build。`));
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(8577); // 输出解析失败也继续，waitForServer 会兜底
      }
    }, 3000);
  });
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 480,
    minHeight: 640,
    title: "twig",
    backgroundColor: "#0a0c10",
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  // 外部链接交系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:\/\//i.test(u)) shell.openExternal(u);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== new URL(url).origin) event.preventDefault();
  });
  mainWindow.loadURL(url);
  mainWindow.on("closed", () => (mainWindow = null));
}

function showMainWindow() {
  if (!mainWindow) return boot();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

async function boot() {
  if (opening || quitting || mainWindow) return;
  opening = true;
  try {
    // Re-check even when restoring a window. The former CLI may no longer own the port.
    const reused = await waitForServer(readyPort, 800);
    if (quitting) return;
    if (!reused) {
      if (serverProcess) throw new Error("twig 服务没有响应，请重新启动。");
      readyPort = await startServer();
      if (!(await waitForServer(readyPort))) throw new Error("twig 服务启动超时");
    }
    if (!quitting) createWindow(`http://127.0.0.1:${readyPort}`);
  } catch (e) {
    const { dialog } = require("electron");
    await dialog.showErrorBox("twig 启动失败", e.message);
    app.quit();
  } finally {
    opening = false;
  }
}

// 单实例：二次启动和 Dock 激活都恢复同一个看板
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.whenReady().then(() => {
    app.on("second-instance", showMainWindow);
    app.on("activate", showMainWindow);
    return boot();
  });

  app.on("window-all-closed", () => {
    // 保持 macOS 惯例：关窗口不退出；真正退出在 will-quit 回收子进程
    if (process.platform !== "darwin") app.quit();
  });

  app.on("will-quit", () => {
    quitting = true;
    if (serverProcess && !serverProcess.killed) serverProcess.kill("SIGTERM");
  });
}
