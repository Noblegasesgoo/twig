import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const main = fileURLToPath(new URL("../desktop/main.cjs", import.meta.url));
const page = readFileSync(new URL("../templates/web/index.html", import.meta.url), "utf8");

// 在独立上下文里执行真实入口，无需安装 Electron、启动子进程或占用端口。
function launch(reuse: boolean, options: { status?: number; page?: string; spawnError?: boolean } = {}) {
  vi.useFakeTimers();
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    quit: vi.fn(),
  });
  const windows: BrowserWindow[] = [];
  class BrowserWindow extends EventEmitter {
    static getAllWindows() { return windows; }
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
    loadURL = vi.fn();
    focus = vi.fn();
    minimized = false;
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; }
    constructor() {
      super();
      windows.push(this);
      this.once("closed", () => windows.splice(windows.indexOf(this), 1));
    }
  }

  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(),
  });
  const spawn = vi.fn(() => {
    if (options.spawnError) setTimeout(() => child.emit("error", new Error("spawn failed")), 0);
    else setTimeout(() => child.stdout.emit("data", "http://127.0.0.1:9021"), 0);
    return child;
  });
  const http = {
    get({ port, path }: { port: number; path: string }, respond: (res: { resume(): void }) => void) {
      const request = new EventEmitter();
      // CLI 不在线时让初次探测超过 800ms 的重试期限。
      if (!reuse && port === 8577) setTimeout(() => request.emit("error"), 900);
      else setTimeout(() => {
        const response = Object.assign(new EventEmitter(), { statusCode: options.status ?? 200, resume() {} });
        respond(response);
        response.emit("data", Buffer.from(options.page ?? (path === "/" ? page : "{}")));
        response.emit("end");
      }, 100);
      return request;
    },
  };
  const dialog = { showErrorBox: vi.fn() };
  const modules: Record<string, unknown> = {
    electron: { app, BrowserWindow, dialog }, "node:path": path, "node:child_process": { spawn }, "node:http": http,
  };
  runInNewContext(readFileSync(main, "utf8"), {
    require: (name: string) => modules[name], __dirname: path.dirname(main),
    process: { platform: "darwin" }, Date, setTimeout, URL,
  }, { filename: main });
  return { app, windows, spawn, child, dialog };
}

afterEach(() => { vi.useRealTimers(); });

describe("macOS 桌面窗口", () => {
  it.each([{ status: 404 }, { status: 200, page: "<title>other app</title>" }])(
    "8577 返回非看板响应（$status）时不打开无关页面", async options => {
      const { app, windows, spawn, dialog } = launch(true, options);
      await vi.runAllTimersAsync();
      expect(windows).toHaveLength(0);
      expect(spawn).not.toHaveBeenCalled();
      expect(dialog.showErrorBox).toHaveBeenCalledWith("twig 启动失败", expect.stringContaining("8577"));
      expect(app.quit).toHaveBeenCalled();
    },
  );

  it("重新开窗之前拒绝被别的服务占用的端口", async () => {
    const response = { page };
    const { app, windows, dialog } = launch(true, response);
    await vi.runAllTimersAsync();
    windows[0].emit("closed");
    response.page = "not twig";
    app.emit("activate");
    await vi.runAllTimersAsync();
    expect(windows).toHaveLength(0);
    expect(dialog.showErrorBox).toHaveBeenCalled();
  });

  it("自启服务退出后，连续激活仅重建一个服务和窗口", async () => {
    const { app, windows, child, spawn } = launch(false);
    await vi.runAllTimersAsync();
    windows[0].emit("closed");
    child.emit("exit", 0);
    app.emit("activate");
    app.emit("second-instance");
    await vi.runAllTimersAsync();
    expect(windows).toHaveLength(1);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("启动子进程失败时报告错误，不能按超时兜底开窗", async () => {
    const { app, windows, dialog } = launch(false, { spawnError: true });
    await vi.runAllTimersAsync();
    expect(windows).toHaveLength(0);
    expect(dialog.showErrorBox).toHaveBeenCalledWith("twig 启动失败", expect.stringContaining("spawn failed"));
    expect(app.quit).toHaveBeenCalled();
  });

  it("子进程已启动但服务尚未就绪时，反复激活不会提前开窗", async () => {
    const { app, windows, spawn } = launch(false);
    await vi.advanceTimersByTimeAsync(950); // 初次探测失败后、下一次探测返回前
    expect(spawn).toHaveBeenCalledTimes(1);
    app.emit("activate");
    app.emit("second-instance");
    expect(windows).toHaveLength(0);
    await vi.runAllTimersAsync();
    expect(windows).toHaveLength(1);
    expect(windows[0].loadURL).toHaveBeenCalledWith("http://127.0.0.1:9021");
  });

  it.each([
    { event: "activate", reuse: true, port: 8577 },
    { event: "activate", reuse: false, port: 9021 },
    { event: "second-instance", reuse: true, port: 8577 },
    { event: "second-instance", reuse: false, port: 9021 },
  ])("$event 恢复唯一窗口并沿用端口 $port", async ({ event, reuse, port }) => {
    const { app, windows, spawn, child } = launch(reuse);
    await vi.runAllTimersAsync();
    const url = `http://127.0.0.1:${port}`;
    expect(windows).toHaveLength(1);
    expect(windows[0].loadURL).toHaveBeenCalledWith(url);

    const previous = windows[0];
    previous.emit("closed");
    app.emit("window-all-closed");
    expect(app.quit).not.toHaveBeenCalled();
    app.emit(event);
    expect(windows).toHaveLength(0);
    await vi.runAllTimersAsync();
    expect(windows).toHaveLength(1);
    const reopened = windows[0];
    expect(reopened).not.toBe(previous);
    expect(reopened.loadURL).toHaveBeenCalledWith(url);
    reopened.minimized = true;
    app.emit(event);
    expect(reopened.minimized).toBe(false);
    expect(reopened.focus).toHaveBeenCalled();
    expect(windows).toHaveLength(1);

    expect(spawn).toHaveBeenCalledTimes(reuse ? 0 : 1);
    expect(child.kill).not.toHaveBeenCalled();
    app.emit("will-quit");
    if (reuse) expect(child.kill).not.toHaveBeenCalled();
    else expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });
});
