(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const status = { done: "已完成", active: "进行中", handoff: "待接手", blocked: "受阻", todo: "待领取" };
  const roles = { reader: "只读", editor: "可编辑" };
  const inviteState = { pending: "待领取", redeemed: "已领取", revoked: "已撤销", expired: "已过期", conflict: "身份冲突" };
  const actions = {
    "admin.rotate": "签发管理员令牌", "admin.revoke": "吊销管理员令牌", "project.add": "新建项目",
    "member.add": "创建成员", "member.rotate": "换发成员令牌", "member.revoke": "吊销成员令牌",
    grant: "设置权限", ungrant: "移除权限", "invite.create": "邀请成员", "invite.revoke": "撤销邀请",
    "invite.redeem": "领取邀请", "record.publish": "发布记录", "memory.write": "写入记忆",
    "memory.invalidate": "作废记忆", "task.create": "创建任务", "task.claim": "领取任务",
    "task.renew": "续租任务", "task.progress": "更新进度", "task.release": "释放任务",
    "task.handoff": "交接任务", "task.complete": "完成任务",
  };
  const firstPage = { project: "", tab: "overview", actor: "", history: [], offset: 0 };
  let page = firstPage;
  let data;
  let token = "";
  let inviteUrl = "";
  let request;
  let pending;
  let revealTimer;

  function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (className) item.className = className;
    return item;
  }

  function button(label, click, className = "quiet", id) {
    const item = node("button", label, className);
    item.type = "button";
    if (id) item.id = id;
    item.addEventListener("click", click);
    return item;
  }

  function date(value) {
    return new Date(value).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short", hour12: false });
  }

  function signOut(message = "") {
    request?.abort();
    request = data = pending = undefined;
    token = inviteUrl = "";
    page = firstPage;
    $("editor").close();
    $("link").close();
    hideLink();
    for (const id of ["content", "fields", "title", "project-id", "projects", "project-select", "recipient",
      "instructions", "message", "action-error", "as-of"]) $(id).replaceChildren();
    $("workspace").hidden = $("session").hidden = true;
    $("sign-in").hidden = $("login").disabled = false;
    $("admin-token").value = "";
    $("auth-error").textContent = message;
    $("admin-token").focus();
  }

  // 每次仅处理一个请求。退出时连同正在等待的响应一起作废。
  async function post(path, body) {
    const controller = new AbortController();
    request = controller;
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch("/admin/" + path, {
        method: "POST", credentials: "omit", cache: "no-store", redirect: "error", signal: controller.signal,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(body),
      });
      if (request !== controller) return;
      if (response.status === 401) {
        signOut("管理员令牌无效或已更换。请使用当前服务器的管理员令牌重新登录。");
        return;
      }
      if (response.status === 409) throw new Error("项目、成员或邀请状态冲突。请刷新后核对，已有成员请直接授权。");
      if (response.status === 400) throw new Error("无法处理这些参数。请核对项目、成员、权限或筛选条件。");
      if (!response.ok) throw new TypeError();
      const result = await response.json();
      if (request === controller) return result;
    } catch (error) {
      if (request !== controller) return;
      if (error.constructor === Error) throw error;
      throw new Error(path === "action"
        ? "未确认操作结果。请取消并刷新，核对状态后再决定是否重试。"
        : "暂时无法连接管理服务。请检查网络和服务器后重试。");
    } finally {
      clearTimeout(timer);
      if (request === controller) request = undefined;
    }
  }

  async function load(next = page, notice = "") {
    if (request || !token) return;
    const loggingIn = !data;
    $("login").disabled = $("refresh").disabled = $("workspace").inert = true;
    $("auth-error").textContent = "";
    $("message").textContent = "正在同步…";
    const input = { project: next.project || undefined, actor: next.actor || undefined,
      before: next.history.at(-1), taskOffset: next.offset || undefined };
    try {
      const result = await post("data", input);
      if (!result) return;
      const changed = page.project !== next.project || page.tab !== next.tab;
      data = result;
      page = next;
      $("sign-in").hidden = true;
      $("workspace").hidden = $("session").hidden = false;
      $("message").textContent = notice;
      render();
      if (changed || loggingIn) {
        $("workspace").inert = false;
        $("title").focus({ preventScroll: true });
        window.scrollTo(0, 0);
      }
    } catch (error) {
      if (loggingIn) {
        signOut(error.message);
      } else {
        $("project-select").value = page.project;
        $("message").replaceChildren(notice + " " + error.message + " 仍显示上次同步的数据。",
          button("重试", () => load(next, notice)));
      }
    } finally {
      $("login").disabled = $("refresh").disabled = $("workspace").inert = false;
    }
  }

  function projectButton(project, label, className) {
    const item = button(label, () => load({ ...firstPage, project }), className);
    item.dataset.project = project;
    if (page.project === project) item.setAttribute("aria-current", "page");
    return item;
  }

  function render() {
    const current = data.projects.find(p => p.project === page.project);
    $("title").textContent = current?.name || "全部项目";
    $("project-id").textContent = current?.project || "";
    $("as-of").textContent = "同步于 " + date(data.asOf);
    $("invite").disabled = !data.projects.length;
    $("projects").replaceChildren(projectButton("", "全部项目", "root"));
    $("project-select").replaceChildren(new Option("全部项目", ""));
    for (const p of data.projects) {
      const item = projectButton(p.project, p.name, "twig");
      item.append(node("small", p.project));
      $("projects").append(item);
      $("project-select").append(new Option(p.name + " · " + p.project, p.project));
    }
    $("project-select").value = page.project;
    for (const tab of $("tabs").children) tab.setAttribute("aria-pressed", String(page.tab === tab.id));
    $("content").replaceChildren();
    if (page.tab === "audit") renderAudit();
    else if (page.tab === "members") renderMembers();
    else renderOverview(current);
  }

  function empty(text, action) {
    const block = node("p", text, "empty");
    if (action) block.append(action);
    $("content").append(block);
  }

  function total(tasks) {
    return Object.values(tasks).reduce((sum, count) => sum + count, 0);
  }

  function progress(tasks) {
    const wrap = node("div", undefined, "progress");
    const count = total(tasks);
    if (!count) {
      wrap.textContent = "尚无任务";
      return wrap;
    }
    const ns = "http://www.w3.org/2000/svg";
    const bar = document.createElementNS(ns, "svg");
    bar.setAttribute("viewBox", "0 0 " + count + " 1");
    bar.setAttribute("preserveAspectRatio", "none");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", Object.keys(status).map(key => status[key] + tasks[key]).join("，"));
    let x = 0;
    for (const key of Object.keys(status)) {
      if (!tasks[key]) continue;
      const segment = document.createElementNS(ns, "rect");
      segment.setAttribute("x", x);
      segment.setAttribute("width", tasks[key]);
      segment.setAttribute("height", "1");
      segment.setAttribute("class", key);
      bar.append(segment);
      x += tasks[key];
    }
    wrap.append(bar);
    return wrap;
  }

  function resources(p) {
    const counts = node("span", undefined, "resources");
    counts.append(node("span", p.memberCount + " 位成员"), node("span", p.recordCount + " 条共享记录"),
      node("span", p.memoryCount + " 条有效共享记忆"));
    return counts;
  }

  function renderOverview(current) {
    if (!data.projects.length) {
      empty("先创建一个项目，再邀请成员或为已有成员授权。", button("新建项目", () => edit("project.add")));
      return;
    }
    const content = $("content");
    const totals = {};
    for (const key of Object.keys(status)) {
      totals[key] = current ? current.tasks[key] : data.projects.reduce((n, p) => n + p.tasks[key], 0);
    }
    const summary = node("section", undefined, "summary");
    const legend = node("div", undefined, "legend");
    for (const key of Object.keys(status)) legend.append(node("span", status[key] + " " + totals[key], key));
    summary.append(node("h2", "任务进展"), legend);
    if (current) summary.append(progress(totals), resources(current));
    content.append(summary);
    if (!current) {
      for (const p of data.projects) {
        const row = projectButton(p.project, "", "project-row");
        const name = node("span", p.name, "project-name");
        name.append(node("small", p.project));
        const track = progress(p.tasks);
        if (total(p.tasks)) {
          const line = node("div", "完成 " + p.tasks.done + " / " + total(p.tasks));
          if (p.tasks.blocked) line.append(node("strong", p.tasks.blocked + " 项受阻", "blocked"));
          track.prepend(line);
        }
        row.append(name, track, resources(p));
        content.append(row);
      }
      return;
    }
    content.append(node("h2", "近期任务"));
    if (!data.tasks.items.length) empty("成员可通过 team_task_write 创建任务。已有任务将在这里显示最近进展。");
    for (const task of data.tasks.items) {
      const row = node("article", undefined, "task-row");
      const info = node("div");
      info.append(node("h3", task.title), node("small", task.key + " · v" + task.revision));
      if (task.blockedBy.length) info.append(node("p", "等待 " + task.blockedBy.join("、"), "blocked"));
      if (task.progress) {
        const detail = node("details");
        detail.append(node("summary", "查看进度"), node("p", task.progress));
        info.append(detail);
      }
      const who = task.to ? "交给 " + task.to : task.owner || (task.state === "done" ? task.author : "未分配");
      row.append(node("span", status[task.state], "state " + task.state), info, node("span", who));
      content.append(row);
    }
    pager("tasks", page.offset / 20, data.tasks.nextOffset, forward => {
      load({ ...page, offset: forward ? data.tasks.nextOffset : page.offset - 20 });
    });
  }

  function actionButton(label, action, item, danger = false) {
    const control = button(label, () => edit(action, item), danger ? "quiet danger" : "quiet");
    control.dataset.action = action;
    control.dataset.member = item.member;
    return control;
  }

  function renderMembers() {
    const content = $("content");
    const inScope = item => !page.project || item.project === page.project;
    const grants = new Map();
    for (const item of data.grants.filter(inScope)) {
      if (!grants.has(item.member)) grants.set(item.member, []);
      grants.get(item.member).push(item);
    }
    const members = data.members.filter(m => !page.project || grants.has(m.member));
    const section = node("div", undefined, "section-title");
    const grant = button("授权已有成员", () => edit("grant"), "secondary", "grant");
    grant.disabled = !data.projects.length || !data.members.length;
    section.append(node("h2", "成员权限（" + members.length + "）"), grant);
    content.append(section);
    if (!members.length) empty(data.projects.length ? "暂无成员。可邀请新成员，已有账号请直接授权。" : "请先新建项目。");
    for (const item of members) {
      const row = node("article", undefined, "member-row");
      const name = node("div");
      name.append(node("h3", item.member), node("small", item.active ? "令牌有效" : "令牌已吊销", item.active ? "" : "danger"));
      const list = node("div");
      for (const permission of grants.get(item.member) || []) {
        const line = node("div", undefined, "permission");
        line.append(node("span", permission.project + " · " + roles[permission.role]),
          actionButton("改权限", "grant", permission), actionButton("移除", "ungrant", permission, true));
        list.append(line);
      }
      if (!list.children.length) list.append(node("small", "未授权任何项目"));
      row.append(name, list);
      if (item.active) row.append(actionButton("吊销令牌", "member.revoke", item, true));
      else row.append(node("small", "请在主机换发令牌"));
      content.append(row);
    }
    const invitations = data.invitations.filter(inScope);
    content.append(node("h2", "邀请记录（" + invitations.length + "）"));
    if (!invitations.length) empty("尚未发出邀请。新成员可以通过私密链接领取个人令牌。");
    for (const item of invitations) {
      const row = node("article", undefined, "invitation-row");
      const name = node("div");
      name.append(node("h3", item.member), node("small", item.project + " · " + roles[item.role]));
      row.append(name, node("span", inviteState[item.status]), node("small", "到期 " + date(item.expiresAt)));
      if (item.status === "pending") row.append(actionButton("撤销邀请", "invite.revoke", item, true));
      content.append(row);
    }
  }

  function pager(type, index, next, update) {
    if (!index && next == null) return;
    const nav = node("nav", undefined, "pager");
    const previous = button("上一页", () => update(false), "secondary", type + "-prev");
    previous.disabled = !index;
    const more = button("下一页", () => update(true), "secondary", type + "-next");
    more.disabled = next == null;
    nav.append(previous, node("span", "第 " + (index + 1) + " 页"), more);
    $("content").append(nav);
  }

  function renderAudit() {
    const content = $("content");
    const form = node("form", undefined, "audit-form");
    const actor = node("input");
    actor.id = "actor";
    actor.setAttribute("aria-label", "操作人");
    actor.placeholder = "成员 ID、@host 或 @admin";
    actor.autocomplete = "off";
    actor.value = page.actor;
    const filter = node("button", "筛选", "primary");
    filter.id = "filter";
    form.addEventListener("submit", event => {
      event.preventDefault();
      load({ ...page, actor: actor.value.trim(), history: [] });
    });
    form.append(actor, filter, button("清除", () => load({ ...page, actor: "", history: [] })));
    content.append(form, node("p", "按操作人精确匹配。@host 表示主机，@admin 表示共用管理员凭据。仅记录开启审计后的成功操作。", "muted"));
    if (!data.audit.items.length) empty("没有匹配的记录。可以清除筛选或切换至全部项目。");
    for (const item of data.audit.items) {
      const row = node("article", undefined, "audit-row");
      const context = [item.project, item.target, roles[item.role], item.revision && "v" + item.revision].filter(Boolean);
      const detail = node("div");
      detail.append(node("h3", actions[item.action] || item.action));
      if (context.length) detail.append(node("small", context.join(" · ")));
      row.append(node("time", date(item.createdAt)), node("span", item.actor), detail);
      content.append(row);
    }
    pager("audit", page.history.length, data.audit.nextBefore, forward => {
      const history = forward ? [...page.history, data.audit.nextBefore] : page.history.slice(0, -1);
      load({ ...page, history });
    });
  }

  function field(label, name, value = "", options) {
    const wrap = node("label", label);
    const control = node(options ? "select" : "input");
    control.name = name;
    control.required = true;
    if (options) {
      for (const [id, text] of options) control.append(new Option(text, id));
    } else if (name === "ttlMinutes") {
      control.type = "number";
      control.min = "1";
      control.max = "10080";
    } else if (name === "name") {
      control.maxLength = 128;
    } else {
      control.pattern = "[a-z0-9_\\-]{1,64}";
      control.title = "请用 1 到 64 个小写英文字母、数字、下划线或连字符";
      control.maxLength = 64;
      control.autocapitalize = "none";
    }
    if (value) control.value = value;
    wrap.append(control);
    $("fields").append(wrap);
    return control;
  }

  function edit(action, item = {}) {
    if (request) return;
    const danger = ["ungrant", "member.revoke", "invite.revoke"].includes(action);
    pending = { action };
    $("editor-title").textContent = actions[action];
    $("action-error").textContent = "";
    $("fields").replaceChildren();
    $("submit").className = danger ? "destructive" : "primary";
    $("submit").textContent = danger ? "确认" + actions[action] : actions[action];
    let hint;
    switch (action) {
      case "project.add":
        hint = "项目 ID 用于接入和授权，可用小写英文字母、数字、下划线和连字符。";
        field("项目 ID", "project");
        field("项目名称", "name");
        break;
      case "grant":
      case "invite.create": {
        const project = field("项目", "project", item.project || page.project,
          data.projects.map(p => [p.project, p.name + " · " + p.project]));
        const member = action === "grant"
          ? field("成员", "member", item.member, data.members.map(m => [m.member, m.member]))
          : field("新成员 ID", "member");
        const role = field("项目权限", "role", item.role || "reader", Object.entries(roles));
        if (action === "invite.create") {
          hint = "仅限新成员。ID 使用小写英文字母、数字、下划线或连字符。已有成员请直接授权。";
          field("有效期（分钟，1 至 10080）", "ttlMinutes", 60);
        } else {
          function updateRole() {
            const current = data.grants.find(g => g.project === project.value && g.member === member.value);
            role.value = current?.role || "reader";
            $("instructions").textContent = current
              ? "当前权限为" + roles[current.role] + "。确认后将替换该成员在此项目的权限。"
              : "只读成员可查看项目资料。可编辑成员还可写入记录、记忆和任务。";
          }
          project.addEventListener("change", updateRole);
          member.addEventListener("change", updateRole);
          updateRole();
          $("submit").textContent = "确认授权";
        }
        break;
      }
      case "ungrant":
        pending = { action, project: item.project, member: item.member };
        hint = "移除 " + item.member + " 在 " + item.project + " 的访问权限？其他项目的权限保留。";
        break;
      case "member.revoke":
        pending.member = item.member;
        hint = "吊销 " + item.member + " 的令牌？该成员将无法访问任何项目。原有授权保留，恢复访问需要在主机换发令牌。";
        break;
      case "invite.revoke":
        pending.id = item.id;
        hint = "撤销 " + item.member + " 加入 " + item.project + " 的邀请？原链接将立即失效。";
        break;
    }
    if (hint) $("instructions").textContent = hint;
    $("editor").showModal();
  }

  $("action-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (request || !pending) return;
    const input = { ...pending, ...Object.fromEntries(new FormData(event.target)) };
    if ("ttlMinutes" in input) input.ttlMinutes = Number(input.ttlMinutes);
    $("submit").disabled = $("cancel").disabled = true;
    $("action-error").textContent = "";
    try {
      const result = await post("action", input);
      if (!result) return;
      $("editor").close();
      if (result.invite) showInvite(result.invite);
      const next = input.action === "project.add" ? { ...firstPage, project: input.project }
        : { ...firstPage, project: page.project ? (input.project ?? page.project) : "", tab: "members" };
      await load(next, actions[input.action] + "成功。");
    } catch (error) {
      $("action-error").textContent = error.message;
    } finally {
      $("submit").disabled = $("cancel").disabled = false;
    }
  });
  $("editor").addEventListener("cancel", event => {
    if (request) event.preventDefault();
  });
  $("cancel").onclick = () => $("editor").close();

  function hideLink() {
    clearTimeout(revealTimer);
    $("invite-url").value = "";
    $("show-link").textContent = "显示";
  }

  function showInvite(item) {
    inviteUrl = item.url;
    $("recipient").textContent = item.member + " · " + item.project + " · " + roles[item.role] + " · 到期 " + date(item.expiresAt);
    $("copy-status").textContent = "";
    hideLink();
    $("link").showModal();
  }
  $("show-link").onclick = () => {
    if ($("invite-url").value) return hideLink();
    $("invite-url").value = inviteUrl;
    $("invite-url").select();
    $("show-link").textContent = "隐藏";
    revealTimer = setTimeout(hideLink, 30000);
  };
  $("copy-link").onclick = async () => {
    hideLink();
    try {
      await navigator.clipboard.writeText(inviteUrl);
      $("copy-status").textContent = "已复制邀请链接。";
    } catch {
      $("copy-status").textContent = "未能复制。请在私密环境下点击显示，再手动复制链接。";
    }
  };
  $("close-link").onclick = () => $("link").close();
  $("link").addEventListener("close", () => {
    inviteUrl = "";
    hideLink();
  });
  $("host").textContent = location.host;
  $("sign-in").addEventListener("submit", event => {
    event.preventDefault();
    if (request) return;
    token = $("admin-token").value.trim();
    $("admin-token").value = "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return signOut("请输入主机签发的完整管理员令牌。");
    load();
  });
  $("logout").onclick = () => signOut();
  $("refresh").onclick = () => load({ ...page, history: [], offset: 0 });
  $("new-project").onclick = () => edit("project.add");
  $("invite").onclick = () => edit("invite.create");
  $("project-select").onchange = event => load({ ...firstPage, project: event.target.value });
  for (const tab of $("tabs").children) {
    tab.onclick = () => load({ ...firstPage, project: page.project, tab: tab.id });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hideLink();
  });
  window.addEventListener("pagehide", () => signOut());
})();
