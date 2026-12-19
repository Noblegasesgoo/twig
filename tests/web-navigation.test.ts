import { afterEach, expect, it, vi } from "vitest";

// 执行真实看板入口，控制概览返回顺序；无需浏览器、真实项目或额外依赖。
async function dashboard() {
  vi.resetModules();
  function element() {
    return {
      style: {}, dataset: {}, classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, focus() {},
      value: "", textContent: "", innerHTML: "", onclick: () => {}, onchange: (_: unknown) => {},
      addEventListener(type: string, listener: () => void) { if (type === "change") this.onchange = listener; },
    };
  }
  const nodes: Record<string, ReturnType<typeof element>> = {};
  const get = (id: string) => nodes[id] ??= element();
  const location = { hash: "" };
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", { replaceState(_a: unknown, _b: string, hash: string) { location.hash = hash; } });
  vi.stubGlobal("localStorage", { getItem() {}, setItem() {} });
  vi.stubGlobal("document", { getElementById: get, documentElement: element(), querySelector: get, addEventListener() {} });
  const overview = () => Response.json({ projects: ["A", "B", "A B", "A  B"].map(name => ({ name, rootPath: "/" + name, error: "未初始化" })) });
  const fetch = vi.fn(async (url: string) => url === "/api/overview" ? overview() :
    Response.json({ files: [url.split("/").pop() + "/features/__files/记录.md"] }));
  vi.stubGlobal("fetch", fetch);
  await import("../templates/web/js/main.js");
  await vi.waitFor(() => expect(get("main").innerHTML).toContain("/A"));
  return { get, fetch, overview };
}

afterEach(() => { vi.unstubAllGlobals(); });

it("项目选择器保留连续空格，避免浏览器从选项文本推导出另一个同名项目", async () => {
  const { get } = await dashboard();
  expect(get("main").innerHTML).toContain('value="A  B"');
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

it("旧档案概览失败不能覆盖新项目文件树", async () => {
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
