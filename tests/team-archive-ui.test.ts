import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { FEATURE_STATUSES } from "../src/domain/types.js";

// Exercise the shipped closure without publishing admin helpers or data on window.
function ui(status = 200) {
  const script = readFileSync(new URL("../templates/team/admin.js", import.meta.url), "utf8");
  const element = { children: [], addEventListener() {} };
  const responses: unknown[] = [], requests: unknown[] = [];
  const api = runInNewContext(script.replace(/\}\)\(\);\s*$/, "return { archiveChange, archiveStatuses, loadArchives }; })();"), {
    location: {}, window: element, document: { ...element, getElementById: () => ({ ...element }) },
    AbortController, setTimeout, clearTimeout,
    fetch: async (url: string, { body }: { body: string }) => {
      requests.push({ url, ...JSON.parse(body) });
      return { ok: status === 200, status, json: async () => responses.shift() };
    },
  });
  return { ...api, requests, responses };
}

it("只有服务确认档案缺失才显示空态，代理或旧服务的 404 不能误导用户重建", async () => {
  const { loadArchives, responses } = ui(404);
  const detail = { project: "shop", archiveKey: "api" };
  responses.push(null, { code: "not_found" }, { code: "not_found", resource: "archive" });
  await expect(loadArchives(detail)).rejects.toThrow("档案接口不可用");
  await expect(loadArchives(detail)).rejects.toThrow("档案接口不可用");
  await expect(loadArchives(detail)).resolves.toEqual({ project: "shop", missing: true });
});

it("档案比较保留空白、换行和完整的 Unicode 字符，长文本的共同首尾不重叠", () => {
  const { archiveChange } = ui();
  expect(archiveChange("a\r\nb", "a\nb")).toEqual(["a", "\r", "", "\nb"]);
  expect(archiveChange("a\n", "a \t\n")).toEqual(["a", "", " \t", "\n"]);
  expect(archiveChange("🔔中文", "🔕中文")).toEqual(["", "🔔", "🔕", "中文"]);
  expect(archiveChange("x1中2y", "x3中4y")).toEqual(["x", "1中2", "3中4", "y"]);
  const prefix = "同".repeat(32767);
  expect(archiveChange(prefix, prefix + "同")).toEqual([prefix, "", "同", ""]);
});

it("搜索和历史游标独立，比较只查询所选项目、功能和版本，拒绝错配的返回值", async () => {
  const { loadArchives, archiveStatuses, requests, responses } = ui();
  expect(archiveStatuses).toEqual(FEATURE_STATUSES);
  const project = "mall", key = "refund", url = "/admin/archives";
  const index = { project, archiveQuery: "退款", archiveStatus: "验证中", archiveOffset: 20 };
  responses.push({ project, spec: null, items: [] });
  await loadArchives(index);
  expect(requests[0]).toEqual({ url, project, action: "index", q: "退款", status: "验证中", offset: 20 });
  const page = { ...index, archiveKey: key, revision: 12, compareRevision: 1, archiveCursors: [13, 3] };
  const record = { project, key, revision: 12 };
  const result = { project, archive: record, compare: { ...record, revision: 1 }, history: { items: [record] } };
  responses.push(result);
  expect(await loadArchives(page)).toEqual(result);
  expect(requests[1]).toEqual({ url, project, action: "detail", key, revision: 12, compareRevision: 1, before: 3 });
  responses.push(result, result);
  await loadArchives({ ...page, archiveCursors: [], historyHead: 12 });
  expect(requests[2].before).toBe(13);
  await loadArchives({ project, archiveKey: key, revision: 12, compareRevision: 1 });
  expect(requests[3]).not.toHaveProperty("before");
  for (const bad of [{ project: "other" }, { archive: { ...record, key: "other" } }, { compare: record },
    { history: { items: [{ key: "other" }] } }]) {
    responses.push({ ...result, ...bad });
    await expect(loadArchives(page)).rejects.toThrow("不匹配");
  }
});
