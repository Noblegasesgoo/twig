import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const script = readFileSync(new URL("../templates/team/messages.js", import.meta.url), "utf8");
const editor = { member: "alice", role: "editor", unread: 1 };
const reader = { member: "alice", role: "reader", unread: 0 };
const message = { id: "first", from: "bob", to: "alice", createdAt: "2026-01-01", content: "请审核" };

// Run the shipped handlers with only the DOM operations used by these interactions.
class Element {
  children: Element[] = [];
  hidden = false;
  open = false;
  value = "";
  textContent = "";
  onclick!: () => Promise<void>;
  onsubmit!: (e: object) => void;
  reset = vi.fn();
  classList = { remove: vi.fn() };
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; this.textContent = ""; }
  close() { this.open = false; }
  showModal() { this.open = true; }
  querySelector() { return this.children[0].children[0]; }
  setAttribute() {}
  removeAttribute() {}
  scrollIntoView() {}
  get text(): string { return this.textContent + this.children.map(node => node.text).join(""); }
}

function page() {
  const nodes: Record<string, Element> = {};
  const get = (id: string) => nodes[id] ??= new Element();
  const tab = Object.assign(new Element(), { dataset: { tab: "subscriptions" } });
  const data = new Map<string, string>();
  Object.assign(get("compose"), { elements: { to: {}, feature: {}, content: {}, subscription: {} } });
  const replies: unknown[] = [], requests: { name: string; arguments: Record<string, unknown> }[] = [];
  const fetch = async (_: string, { body }: { body: string }) => {
    const { id, params } = JSON.parse(body);
    requests.push(params);
    const reply = replies.shift();
    if (reply === undefined) throw new Error("offline");
    return { ok: true, json: () => ({ id, result: { content: [{ text: JSON.stringify(reply) }] } }) };
  };
  runInNewContext(script, {
    window: { addEventListener() {} }, fetch, AbortController, AbortSignal, crypto,
    document: { getElementById: get, createElement: () => new Element(),
      querySelectorAll: (selector: string) => selector === "[data-tab]" ? [tab] : [] },
    FormData: class { get = data.get.bind(data); has = data.has.bind(data); },
  });
  async function submit(id: string) {
    get(id).onsubmit({ preventDefault() {}, currentTarget: get(id) });
    await setImmediate();
  }
  get("token").value = "t".repeat(43);
  get("project").value = "demo";
  return { get, tab, replies, requests, data, submit };
}

it("登录失败不保留令牌或部分登录的身份", async () => {
  const { get, replies, requests, submit } = page();
  get("token").value = "无效令牌";
  await submit("login");
  expect(get("notice").text).toContain("令牌");
  expect(requests).toHaveLength(0);
  get("token").value = "t".repeat(43);
  replies.push(editor);
  await submit("login");
  expect(get("token").value).toBe("");
  expect(get("workspace").hidden).toBe(true);
  expect(get("identity").text).toBe("");
});

it("降权后确认已读收起回复，切换订阅时断线不保留写消息入口", async () => {
  const { get, tab, replies, submit } = page();
  replies.push(editor, { effective: ["messages"] }, { items: [message] }, { ...message, readAt: "2026-01-02" }, reader);
  await submit("login");
  expect(get("detail").text).toContain("回复");
  await get("detail").children.at(-1)!.children[0].onclick();
  expect(get("detail").text).toContain("已读");
  expect(get("detail").children.at(-1)!.children).toHaveLength(0);
  replies.push(reader, { items: [] });
  await tab.onclick();
  expect(get("create").hidden).toBe(false);
  tab.dataset.tab = "inbox";
  await tab.onclick();
  expect(get("notice").text).toContain("连接中断");
  expect(get("create").hidden).toBe(true);
});

it("发送丢响应可原样重试，已发送页清除旧筛选并按回执选中本次消息", async () => {
  const { get, tab, data, replies, requests, submit } = page();
  replies.push(editor, { effective: ["messages"] }, { items: [] }, editor, { effective: ["messages"] }, { items: [] }, editor, { effective: ["messages"] }, { items: [] });
  await submit("login");
  tab.dataset.tab = "sent";
  await tab.onclick();
  data.set("feature", "筛选条件");
  await submit("filters");
  data.clear();
  get("create").onclick();
  data.set("to", "bob");
  data.set("content", "本次发送");
  await submit("compose");
  expect(get("error").text).toContain("重试");
  expect(get("editor").open).toBe(true);
  const sent = { ...message, id: "sent", content: "本次发送" };
  replies.push(sent, editor, { effective: ["messages"] }, { items: [message, sent] });
  await submit("compose");
  const sends = requests.filter(r => r.name === "team_message_send");
  expect(sends).toHaveLength(2);
  expect(sends[1].arguments.requestId).toBeTruthy();
  expect(sends[1]).toEqual(sends[0]);
  expect(requests.at(-1)!.arguments).toEqual({ project: "demo", box: "sent" });
  expect(get("detail").text).toContain(sent.content);
  get("create").onclick();
  replies.push(sent);
  await submit("compose");
  expect(get("notice").text).toContain("消息已发送");
  expect(get("editor").open).toBe(false);
});

it("编辑者失去独立发信权限时不显示写信及回复入口", async () => {
  const { get, replies, requests, submit } = page();
  replies.push(editor, { effective: ["records"] }, { items: [message] });
  await submit("login");
  expect(requests[1].name).toBe("team_permissions");
  expect(get("create").hidden).toBe(true);
  expect(get("detail").text).not.toContain("回复");
  expect(get("detail").text).toContain(message.content);
});

it("重试回执已不在第一页时不打开其他消息", async () => {
  const { get, replies, submit } = page();
  replies.push(editor, { effective: ["messages"] }, { items: [] });
  await submit("login");
  get("create").onclick();
  replies.push({ id:"old-receipt" }, editor, { effective: ["messages"] }, { items: [message] });
  await submit("compose");
  expect(get("detail").text).toContain("old-receipt");
  expect(get("detail").text).not.toContain(message.content);
});

it("订阅详情同时标明上游任务与已解除依赖的目标任务", async () => {
  const { get, tab, replies, submit } = page();
  const sub = { name: "qa", types: ["task"], feature: "验证", revision: 1 };
  const event = { type: "task", key: "接口开发", action: "complete", unblocked: ["验证", "文档"] };
  replies.push(reader, { items: [] }, reader, { items: [sub] }, { revision: 1, items: [event] });
  await submit("login");
  await tab.onclick();
  expect(get("detail").text).toContain("任务 · 接口开发 · complete");
  expect(get("detail").text).toContain("已解除依赖的任务 · 验证");
  expect(get("detail").text).not.toContain("文档");
});
