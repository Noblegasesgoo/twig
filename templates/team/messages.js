"use strict";
const $ = id => document.getElementById(id);
const form = $("compose"), fields = form.elements, modal = $("editor");
const tabs = document.querySelectorAll("[data-tab]");
const labels = { record: "记录", memory: "记忆", task: "任务" };
let token, project, member, tab, filters, next, draft, pending, busy = false, seq = 0;
const el = (tag, text = "", className = "") => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
};
function button(text, fn, style) {
  const b = el("button", text, style);
  b.onclick = () => run(fn);
  return b;
}
function date(value) {
  return new Date(value).toLocaleString("zh-CN", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}
function logout() {
  pending?.abort();
  token = project = member = draft = filters = next = tab = undefined;
  modal.close();
  form.reset();
  $("login").reset();
  $("filters").reset();
  for (const name of ["rows", "detail", "identity", "heading", "notice", "error", "count"]) $(name).replaceChildren();
  $("account").hidden = $("workspace").hidden = true;
  $("login").hidden = false;
}
$("logout").onclick = logout;
window.addEventListener("pagehide", logout);
async function run(fn) {
  if (busy) return;
  busy = true;
  pending = new AbortController();
  $("notice").textContent = $("error").textContent = "";
  const controls = document.querySelectorAll("button:not(#logout),input,textarea");
  for (const node of controls) node.disabled = true;
  // A failed refresh must not turn a confirmed write into a prompt to retry it.
  let confirmed;
  try {
    await fn(message => { confirmed = message; });
  } catch (e) {
    if (pending.signal.aborted) return;
    if (e.code === "unauthorized" || (e.code === "forbidden" && !modal.open) || !$("login").hidden) logout();
    const errors = {
      unauthorized: "令牌无效或已撤销，请重新登录。",
      forbidden: "当前操作没有权限，请核对项目授权。若有草稿，请先复制内容再刷新。",
      invalid: "请核对项目、成员、功能标识及输入格式。消息和订阅中不能包含凭证。",
      conflict: "数据已变化或已达订阅上限。请刷新后核对版本、请求和订阅数量。",
    };
    const notice = $(modal.open ? "error" : "notice");
    const fallback = modal.open && draft && !draft.sub
      ? "未收到发送结果。请保留原内容，点击「发送」重试，或取消后到已发送中核对。"
      : "连接中断或服务暂不可用，请刷新确认状态后再试。";
    notice.textContent = confirmed
      ? confirmed + "。" + (errors[e.code] || "未能更新页面，请稍后刷新查看。")
      : errors[e.code] || fallback;
    notice.scrollIntoView({ block: "nearest" });
  } finally {
    busy = false;
    for (const node of controls) node.disabled = false;
  }
}

// Use the same stateless MCP tools as the member's Agent. Never put the token into URLs or storage.
async function call(name, args = {}) {
  const id = ++seq;
  const response = await fetch("/mcp", {
    method: "POST", redirect: "error", credentials: "omit", cache: "no-store",
    signal: AbortSignal.any([pending.signal, AbortSignal.timeout(15000)]),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { project, ...args } } }),
  });
  if (response.status === 401 || response.status === 403) throw { code: "unauthorized" };
  if (!response.ok) throw new Error();
  const reply = await response.json();
  pending.signal.throwIfAborted();
  if (reply.id !== id) throw new Error();
  const { result } = reply;
  const data = JSON.parse(result.content[0].text);
  if (result.isError) throw data;
  return data;
}
async function context() {
  $("create").hidden = true;
  $("count").textContent = "";
  const start = await call("team_inbox_status");
  member = start.member;
  $("identity").textContent = project + " / " + member;
  $("count").textContent = start.unread || "";
  if (tab !== "subscriptions" && start.role !== "editor") return;
  if (tab !== "subscriptions") {
    const permissions = await call("team_permissions");
    if (!permissions.effective.includes("messages")) return;
  }
  $("create").hidden = false;
}
$("login").onsubmit = e => {
  e.preventDefault();
  run(async () => {
    project = $("project").value;
    token = $("token").value;
    $("token").value = "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw { code: "unauthorized" };
    await load("inbox");
    $("login").hidden = true;
    $("account").hidden = $("workspace").hidden = false;
  });
};
function select(row) {
  for (const item of $("rows").children) item.removeAttribute("aria-current");
  row.setAttribute("aria-current", "true");
  $("detail").replaceChildren();
}
function showMessage(item, row) {
  select(row);
  const inbox = tab === "inbox";
  const title = el("div", "", "headline");
  title.append(el("h2", (inbox ? "来自 " + item.from : "发给 " + item.to)), el("time", date(item.createdAt)));
  const tags = [item.feature && "功能 " + item.feature, item.agent && "收件 Agent " + item.agent,
    item.replyTo && "回复 " + item.replyTo.slice(0, 8), item.readAt ? "已读 " + date(item.readAt) : "未读"];
  const actions = el("div", "", "actions");
  if (inbox && !item.readAt) actions.append(button("标记已读", async confirmed => {
    const updated = await call("team_message_ack", { id: item.id });
    confirmed("已标记为已读");
    if (filters.unread) return load();
    Object.assign(item, updated);
    row.querySelector("strong").classList.remove("new");
    // Keep the receipt visible even if the role refresh fails. Recreate the
    // reply button only after checking that this member is still an editor.
    try { await context(); }
    finally { if (!pending.signal.aborted) showMessage(item, row); }
  }, "primary"));
  if (inbox && !$("create").hidden) actions.append(button("回复", () => edit(item)));
  $("detail").append(title, el("p", tags.filter(Boolean).join(" · ")), el("p", item.content, "text"), actions);
}
async function showEvents(item, row) {
  select(row);
  const page = await call("team_subscription_events", { name: item.name });
  if (page.revision !== item.revision) throw { code: "conflict" };
  const detail = $("detail"), controls = el("div", "", "actions");
  detail.append(el("h2", item.name), el("p", item.types.map(t => labels[t]).join("、") + " · " + (item.feature || "整个项目")));
  const events = el("ol");
  for (const event of page.items) {
    const line = el("li", labels[event.type] + " · " + event.key + " · " + (event.action || event.kind));
    if (event.type === "task" && event.unblocked.length) {
      const tasks = event.unblocked.filter(key => !item.feature || key === item.feature);
      if (tasks.length) line.append(el("p", "已解除依赖的任务 · " + tasks.join("、")));
    }
    line.append(el("p", event.author + " · 版本 " + event.revision + " · " + date(event.createdAt)));
    events.append(line);
  }
  const advanced = page.after !== page.nextCursor;
  if (page.items.length) detail.append(events);
  else detail.append(el("p", advanced ? "本页无匹配事件，仍需确认已扫描的位置。" : "已是最新，稍后刷新查看新事件。", "text"));
  if (advanced) controls.append(button(page.hasMore ? "确认并看下一页" : "确认本页", async confirmed => {
    await call("team_subscription_write", { name: item.name, expectedRevision: page.revision,
      action: "ack", after: page.after, cursor: page.nextCursor });
    confirmed("本页已确认");
    await load(tab, item.name);
  }, "primary"));
  controls.append(button("修改", () => edit(item)), button("取消订阅", async confirmed => {
    if (!confirm("取消订阅「" + item.name + "」？重新创建会从新位置开始。")) return;
    await call("team_subscription_write", { action: "remove", name: item.name, expectedRevision: item.revision });
    confirmed("订阅已取消");
    await load();
  }));
  detail.append(controls);
}
async function rows(before, focus) {
  const sub = tab === "subscriptions";
  const data = sub ? await call("team_subscriptions") : await call("team_messages", { box: tab, ...filters, before });
  next = data.nextBefore;
  $("more").hidden = !next;
  const list = $("rows");
  if (!before && !data.items.length && !focus) {
    list.append(el("p", sub ? "暂无订阅" : "没有匹配的消息", "empty"));
    $("detail").append(el("p", sub ? "新建订阅，按任务、记录或记忆跟进项目。" : "刷新信箱或调整筛选条件。", "empty"));
    return;
  }
  let initial;
  for (const item of data.items) {
    const open = () => sub ? showEvents(item, row) : showMessage(item, row);
    const row = button("", async () => { await open(); $("detail").focus(); });
    const title = el("div", "", "headline");
    if (sub) {
      title.append(el("strong", item.name), el("code", item.feature || "整个项目"));
      row.append(title, el("p", item.types.map(t => labels[t]).join("、")));
    } else {
      title.append(el("strong", tab === "inbox" ? item.from : item.to, item.readAt ? "" : "new"), el("time", date(item.createdAt)));
      row.append(title, el("p", [item.feature, item.content].filter(Boolean).join(" · ")));
    }
    list.append(row);
    if (focus ? (sub ? item.name : item.id) === focus : !initial) initial = open;
  }
  if (!before && focus && !initial) {
    $("detail").append(el("p", "已保存，回执 " + focus + " 不在当前页，请按编号核对。", "empty"));
  } else if (!before) await initial?.();
}
async function load(box = tab, focus) {
  if (tab !== box || (box === "sent" && focus)) { filters = {}; $("filters").reset(); }
  tab = box;
  $("more").hidden = true;
  $("detail").replaceChildren();
  $("rows").replaceChildren();
  for (const b of tabs) {
    if (tab === b.dataset.tab) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  $("filters").hidden = tab === "subscriptions";
  $("create").textContent = tab === "subscriptions" ? "新建订阅" : "写消息";
  await context();
  await rows(undefined, focus);
}
for (const b of tabs) b.onclick = () => run(() => load(b.dataset.tab));
$("more").onclick = () => run(() => rows(next));
$("reload").onclick = () => run(() => load());
$("filters").onsubmit = e => {
  e.preventDefault();
  const values = new FormData(e.currentTarget);
  filters = { agent: values.get("agent") || undefined, feature: values.get("feature") || undefined, unread: values.has("unread") };
  run(() => load());
};

function edit(item) {
  form.reset();
  const sub = tab === "subscriptions";
  draft = { item, sub, requestId: crypto.randomUUID() };
  $("error").textContent = "";
  $("heading").textContent = sub ? (item ? "修改订阅" : "新建订阅") : (item ? "回复 " + item.from : "写消息");
  $("save").textContent = sub ? "保存订阅" : "发送";
  $("rules").hidden = !sub;
  $("address").hidden = $("body").hidden = sub;
  fields.to.required = fields.content.required = !sub;
  fields.subscription.required = sub;
  fields.subscription.readOnly = fields.to.readOnly = !!item;
  fields.feature.readOnly = !sub && !!item;
  fields.feature.value = item?.feature || "";
  if (sub && item) {
    fields.subscription.value = item.name;
    for (const checkbox of fields.types) checkbox.checked = item.types.includes(checkbox.value);
  } else if (item) fields.to.value = item.from;
  modal.showModal();
}
$("create").onclick = () => edit();
$("cancel").onclick = () => modal.close();
modal.oncancel = event => { if (busy) event.preventDefault(); };
modal.onclose = () => { draft = undefined; form.reset(); };
form.onsubmit = e => {
  e.preventDefault();
  const data = new FormData(form);
  const feature = data.get("feature") || undefined;
  run(async confirmed => {
    if (draft.sub) {
      const name = data.get("subscription");
      await call("team_subscription_write", { name, action: "set", types: data.getAll("types"),
        expectedRevision: draft.item?.revision || 0, feature });
      confirmed("订阅已保存");
      modal.close();
      await load(tab, name);
    } else {
      const sent = await call("team_message_send", { to: data.get("to"), agent: data.get("agent") || undefined,
        content: data.get("content"), feature, replyTo: draft.item?.id, requestId: draft.requestId });
      confirmed("消息已发送");
      modal.close();
      await load("sent", sent.id);
    }
  });
};
