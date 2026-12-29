import { afterEach, expect, it, vi } from "vitest";

// 执行真实看板入口，控制概览返回顺序；无需浏览器、真实项目或额外依赖。
async function dashboard(features?: unknown[]) {
  vi.resetModules();
  function element() {
    return {
      style: {}, dataset: {}, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, focus: vi.fn(),
      value: "", textContent: "", innerHTML: "", onclick: (_?: unknown): unknown => {}, onchange: (_: unknown) => {}, oninput: (_: unknown) => {},
      parentElement: { classList: { toggle: vi.fn(), remove: vi.fn() } },
      querySelectorAll() { return []; }, querySelector: () => get("current-row"),
      addEventListener(type: string, listener: () => void) {
        if (type === "change") this.onchange = listener;
        if (type === "click") this.onclick = listener;
        if (type === "input") this.oninput = listener;
      },
    };
  }
  let click: (event: unknown) => void;
  const nodes: Record<string, ReturnType<typeof element>> = {};
  const get = (id: string) => nodes[id] ??= element();
  const location = { hash: "" };
  vi.stubGlobal("window", { addEventListener: vi.fn(), confirm: vi.fn(() => false) });
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", { replaceState(_a: unknown, _b: string, hash: string) { location.hash = hash; } });
  vi.stubGlobal("localStorage", { getItem() {}, setItem() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("document", { getElementById: get, documentElement: element(), querySelector: get, querySelectorAll: () => [],
    addEventListener(type: string, fn: typeof click) { if (type === "click") click = fn; } });
  const names = ["A", "B", "A B", "A  B"];
  const overview = () => Response.json({ projects: names.map(name => ({
    name, rootPath: "/" + name, ...(features ? { features: name === "A" ? features : [entry("other")] } : { error: "未初始化" }),
  })) });
  const fetch = vi.fn(async (url: string, _options?: { body: string }) => url === "/api/overview" ? overview() :
    url === "/api/projects" ? Response.json({ projects: names.map(name => ({ name })) }) :
    Response.json({ files: [url.split("/").pop() + "/features/__files/记录.md"], warnings: [], items: [], runs: [] }));
  vi.stubGlobal("fetch", fetch);
  await import("../templates/web/js/main.js");
  await vi.waitFor(() => expect(get("main").innerHTML).toContain("/A"));
  return { get, fetch, overview,
    search: (value: string) => get("main").oninput({ target: { id: "feature-search", value } }),
    change: (value: string, id = "feature-filter") => get("main").onchange({ target: { id, value } }),
    press: (dataset: Record<string,string>, id = "") => click({ target: { closest: () => ({ dataset, id }) } }),
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

it("编辑中拒绝放弃时，重复选择、刷新、切换项目、返回看板均保留草稿", async () => {
  const { get, fetch } = await dashboard();
  get("tab-files").onclick();
  await vi.waitFor(() => expect(get("file-tree").innerHTML).toContain("记录.md"));
  const select = () => get("file-tree").onclick({ target: {
    closest: (key: string) => key === "button.file" && { dataset: { path: "doc/note.md" } },
  } });
  fetch.mockResolvedValueOnce(Response.json({ content: "first", target: "binding" }));
  select();
  const editor = get("editor");
  await vi.waitFor(() => expect(editor.value).toBe("first"));
  editor.value = "draft";
  editor.oninput({});
  fetch.mockClear();
  select();
  get('[data-role="refresh"]').onclick();
  get("file-project").value = "B";
  await get("file-project").onchange({ target: get("file-project") });
  get("tab-board").onclick();
  expect(get("file-project").value).toBe("A");
  expect(fetch).not.toHaveBeenCalled();
  expect(editor.value).toBe("draft");
  expect(get("editor-status").textContent).toContain("未保存");
  expect(location.hash).toBe("#files");

  const slow = Promise.withResolvers<Response>();
  fetch.mockImplementationOnce(() => slow.promise);
  const saving = get("editor-save").onclick();
  editor.value = "next";
  slow.resolve(Response.json({ staged: true }));
  await saving;
  expect(get("editor-status").textContent).toContain("仍有未保存");
  fetch.mockResolvedValueOnce(Response.json({ staged: null }));
  await get("editor-save").onclick();
  expect(get("editor-status").textContent).toContain("无需暂存");
  expect(JSON.parse(fetch.mock.calls.at(-1)![1]!.body)).toMatchObject({ previous:"draft", content:"next", target:"binding" });
});

it("同一行编辑和原样保存保留 CR、CRLF 及混合换行", async () => {
  const { withLineEndings } = await import("../templates/web/js/files.js");
  expect(withLineEndings("x\r\n", "y\n")).toBe("y\r\n");
  expect(withLineEndings("a\rb\nc", "a\nb\nc")).toBe("a\rb\nc");
});

it("主题存储不可用时仍能进入并切换主题", async () => {
  const { get } = await dashboard();
  const bad = () => { throw new Error("storage disabled"); };
  vi.stubGlobal("localStorage", { getItem:bad, setItem:bad });
  vi.resetModules();
  const { initTheme, applyTheme, currentTheme } = await import("../templates/web/js/theme.js");
  initTheme();
  expect(get("theme-toggle").dataset.theme).toBe("dark");
  applyTheme("light");
  expect(currentTheme()).toBe("light");
});

it("项目选择器保留连续空格，避免浏览器从选项文本推导出另一个同名项目", async () => {
  const { get } = await dashboard();
  expect(get("main").innerHTML).toContain('value="A  B"');
});

it("不兼容的个人库在看板显示恢复说明，刷新成功后清除提示", async () => {
  const { get, fetch } = await dashboard();
  const message = "个人数据库 v5 不兼容。\n先备份，再运行 twig doctor。";
  fetch.mockResolvedValueOnce(Response.json({ error: message }, { status: 409 }));
  get('[data-role="refresh"]').onclick();
  await vi.waitFor(() => expect(get("notice").textContent).toBe(message));
  get('[data-role="refresh"]').onclick();
  await vi.waitFor(() => expect(get("notice").textContent).toBe(""));
});

it("档案只请求名称与默认项目文件树，空列表和版本错误不发后续请求", async () => {
  const { get, fetch } = await dashboard();
  fetch.mockClear();
  get("tab-files").onclick();
  await vi.waitFor(() => expect(get("file-tree").innerHTML).toContain("A/features/__files/记录.md"));
  expect(get("file-project").innerHTML).toContain('value="A  B"');
  expect(fetch.mock.calls).toEqual([["/api/projects"], ["/api/files/A"]]);

  fetch.mockResolvedValueOnce(Response.json({ projects: [] }));
  get('[data-role="refresh"]').onclick();
  await vi.waitFor(() => expect(get("file-tree").innerHTML).toContain("尚未登记"));
  expect(get("file-project").innerHTML).toBe("");

  fetch.mockResolvedValueOnce(Response.json({ error: "备份后运行 twig init" }, { status: 409 }));
  get('[data-role="refresh"]').onclick();
  await vi.waitFor(() => expect(get("file-tree").textContent).toContain("备份后运行 twig init"));
  expect(fetch.mock.calls.slice(2)).toEqual([["/api/projects"], ["/api/projects"]]);
});

it("档案→看板→档案快速往返，在概览返回前仍沿用刚选择的项目", async () => {
  const { get, fetch, overview } = await dashboard();
  get("tab-files").onclick();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/files/A"));
  const select = get("file-project");
  select.value = "B";
  await select.onchange({ target: select });
  const slow = Promise.withResolvers<Response>();
  fetch.mockImplementationOnce(() => slow.promise);
  get("tab-board").onclick();
  get("tab-files").onclick();
  slow.resolve(overview());
  await vi.waitFor(() => expect(fetch).toHaveBeenLastCalledWith("/api/files/B"));
});

it("看板→档案→看板快速往返，不使用上次打开档案时残留的项目", async () => {
  const { get, fetch, overview } = await dashboard();
  get("file-project").value = "A";
  get("main").onchange({ target: { id: "picker", value: "B" } });
  const slow = Promise.withResolvers<Response>();
  fetch.mockImplementationOnce(() => slow.promise);
  get("tab-files").onclick();
  get("tab-board").onclick();
  slow.resolve(overview());
  await new Promise(resolve => setImmediate(resolve));
  expect(get("main").innerHTML).toContain("/B");
});

it("旧项目列表请求失败不能覆盖新项目文件树", async () => {
  const { get, fetch } = await dashboard();
  const slow = Promise.withResolvers<Response>();
  fetch.mockImplementationOnce(() => slow.promise);
  get("tab-files").onclick();
  get('[data-role="refresh"]').onclick();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/files/A"));
  slow.reject(new Error("旧请求失败"));
  await new Promise(resolve => setImmediate(resolve));
  expect(get("file-tree").textContent).not.toContain("旧请求失败");
});

it("功能名 __files 不会被误当作目录内部的文件数组", async () => {
  const { get } = await dashboard();
  get("tab-files").onclick();
  await vi.waitFor(() => expect(get("file-tree").innerHTML).toContain("A/features/__files/记录.md"));
});

function entry(key: string, status = "开发中", fields = {}) {
  return { key, status, paths: [], conflicts: [], unknown: [], openChecklistItems: [], dependsOn: [], blockedBy: [], ...fields };
}

it("搜索与筛选取交集，保留原始下标；空结果清除详情，清空后恢复焦点", async () => {
  const { get, fetch, search, change, press } = await dashboard([
    entry("done", "已完成"), entry("api", "排队中", { action: "restart", title: "支付 <b>", mainSession: "Alpha" }),
    entry("app", "验证中", { action: "review", branch: "DEV-mobile" }),
  ]);
  search("支付");
  expect(get("feature-results").innerHTML).toContain("&lt;b&gt;");
  expect(get("feature-filter").innerHTML).toContain("已完成 (0)");
  search("aLPhA");
  expect(get("feature-results").innerHTML).toContain('data-index="1"');
  expect(get("detail").innerHTML).not.toContain("获取主锁");
  search(" DEV-");
  expect(get("feature-count").textContent).toBe("1 / 3");
  change("restart");
  expect(get("detail").innerHTML).not.toContain("data-action");
  expect(get("feature-results").innerHTML).toContain("没有匹配");
  press({}, "feature-reset");
  expect(get("feature-search").focus).toHaveBeenCalled();
  expect(get("feature-count").textContent).toBe("3 / 3");
  change("review");
  press({ index: "2" });
  expect(get("detail").innerHTML).toContain("DEV-mobile");
  expect(get("key").focus).toHaveBeenCalled();
  press({ action: "back" });
  expect(get("current-row").focus).toHaveBeenCalled();
  expect(fetch.mock.calls.every(args => args.length === 1)).toBe(true);
});

it("展示完整路径、其他直接依赖、缺失项和环，支持跨筛选上下游跳转", async () => {
  const { get, press, change, search } = await dashboard([
    entry("web", "排队中", { action: "blocked", blockedBy: ["api", "alt"], dependsOn: ["api", "alt", "base"],
      trace: { paths: [
        { kind: "unfinished", path: ["web", "api", "model"], status: "开发中" },
        { kind: "missing", path: ["web", "api", "<missing>"] },
        { kind: "cycle", path: ["web", "api", "web"] },
        { kind: "limit", path: ["web", "api"] },
      ], omitted: 2 } }),
    entry("api", "排队中", { blockedBy: ["model"] }), entry("alt"), entry("base", "已完成"),
    entry("model", "开发中", { action: "held", waitingOnMe: ["api"], lock: { sessionId: "Owner", heldMs: 3000 } }),
  ]);
  change("blocked");
  search("web");
  const html = get("detail").innerHTML;
  for (const key of ["api", "alt", "model", "base"]) expect(html).toContain(`data-dependency="${key}"`);
  for (const label of ["缺少登记", "&lt;missing&gt;", "循环依赖", "达到追溯上限", "另有 2", "Owner 持锁"]) expect(html).toContain(label);
  expect(html).not.toContain('data-dependency="&lt;missing&gt;"');
  press({ dependency: "model" });
  expect(get("feature-search").value).toBe("");
  expect(get("feature-count").textContent).toBe("5 / 5");
  expect(get("key").focus).toHaveBeenCalled();
  expect(get("detail").innerHTML).toContain("等待本功能");
  press({ dependency: "api" });
  expect(get("detail").innerHTML).toContain('id="key">api');
  expect(get("detail").innerHTML).toContain('data-dependency="web"');
});

it("旧版概览可区分排队原因，超时和范围交叠独立于行动分类；刷新保留筛选，换项目清空", async () => {
  const { get, change, search } = await dashboard([
    entry("wait", "排队中", { blockedBy: ["missing"] }), entry("ready", "排队中"), entry("manual", "阻塞"),
    entry("owned", "验证中", { lock: { sessionId: "Pilot", stale: true, heldMs: 1234 }, conflicts: [{ key: "manual" }] }),
    entry("idea", "待澄清"), entry("done", "已完成"),
  ]);
  expect(get("detail").innerHTML).toContain("缺少登记");
  for (const label of ["受阻 (2)", "可重新开工 (1)", "待确认 (1)", "已完成 (1)", "已持锁 (1)"]) {
    expect(get("feature-filter").innerHTML).toContain(label);
  }
  for (const filter of ["held", "conflict", "stale"]) {
    change(filter);
    expect(get("feature-results").innerHTML).toContain("Pilot");
    expect(get("feature-count").textContent).toBe("1 / 6");
  }
  search("pilot");
  get("feature-filter").innerHTML = "";
  get('[data-role="refresh"]').onclick();
  await vi.waitFor(() => expect(get("feature-filter").innerHTML).toContain('value="stale" selected'));
  expect(get("feature-search").value).toBe("pilot");
  change("B", "picker");
  expect(get("feature-search").value).toBe("");
  expect(get("feature-filter").innerHTML).toContain('value="all" selected');
  expect(get("detail").innerHTML).toContain('id="key">other');
});
