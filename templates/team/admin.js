(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const status = { done: "已完成", active: "进行中", handoff: "待接手", blocked: "受阻", todo: "待领取" };
  const roles = { reader: "只读", editor: "可编辑" };
  const capabilities = {
    tasks: "写入和交接任务", plans: "批量创建计划", records: "发布共享记录和提交规范提案",
    memory: "写入记忆", messages: "发送消息", sources: "预览业务数据",
  };
  const inviteState = { pending: "待领取", redeemed: "已领取", revoked: "已撤销", expired: "已过期", conflict: "身份冲突" };
  const actions = {
    "experience.policy": "修改自动记忆设置", "experience.capture": "采集记忆", "experience.skip": "跳过采集",
    "experience.publish": "发布记忆", "experience.reject": "退回记忆", "experience.merge": "合并记忆",
    "experience.retire": "停用记忆", "experience.revalidate": "复核记忆", "experience.rollback": "恢复历史记忆",
    "knowledge.import": "审核入库", "knowledge.retire": "停用知识", "policy.update": "修改项目规范",
    "spec.propose": "提交规范", "spec.approve": "通过规范", "spec.reject": "驳回规范", "gate.review": "核验任务",
    "admin.rotate": "签发管理员令牌", "admin.revoke": "吊销管理员令牌", "project.add": "新建项目",
    "permissions.update": "调整操作权限", "permissions.reset": "恢复角色默认权限",
    "permissions.tasks_revoked": "收回任务权限",
    "delivery.confirm": "确认交付", "delivery.revoke": "撤销交付",
    "run.start": "开始执行", "run.succeed": "执行成功", "run.fail": "执行失败", "run.cancel": "执行取消",
    permissions: "操作权限",
    "member.add": "创建成员", "member.rotate": "换发成员令牌", "member.revoke": "吊销成员令牌",
    grant: "设置权限", ungrant: "移除权限", "invite.create": "邀请成员", "invite.revoke": "撤销邀请",
    "invite.redeem": "领取邀请", "record.publish": "发布记录", "memory.write": "写入记忆",
    "memory.invalidate": "作废记忆", "task.create": "创建任务", "task.claim": "领取任务",
    "task.renew": "续租任务", "task.progress": "更新进度", "task.release": "释放任务",
    "task.handoff": "交接任务", "task.complete": "完成任务",
    "secret.create": "录入平台密钥", "secret.rotate": "轮换平台密钥", "secret.revoke": "撤销平台密钥",
    "source.create": "接入业务库", "source.rotate": "轮换业务库密码", "source.revoke": "撤销业务库",
    "source.authorize": "调整只读授权", "source.catalog": "测试业务库连接", "source.read": "预览业务数据",
  };
  const settings = { readiness: "部署健康", storage: "团队存储", sources: "业务库", secrets: "平台密钥" };
  const stages = {
    todo: "待领取", blocked: "依赖受阻", active: "进行中", handoff: "待接手",
    review: "待验收", ready: "待确认交付", confirmed: "已确认交付", revoked: "已撤销交付",
  };
  const engines = { postgresql: "PostgreSQL", mysql: "MySQL" };
  const secretTypes = { secret_key: "Secret Key", token: "Token" };
  const firstPage = { project: "", tab: "overview", actor: "", history: [], offset: 0 };
  let page = firstPage;
  let data;
  let integrations, library, governance, report, workbench, delivery, health, archives;
  let token = "";
  let inviteUrl = "";
  let request;
  let pending;
  let policyDraft;
  window.addEventListener("beforeunload", event => {
    if (policyDraft) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
  let revealTimer;
  let stopMonitor;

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
    stopMonitor?.();
    stopMonitor = undefined;
    request?.abort();
    request = data = library = governance = integrations = report = pending = undefined;
    workbench = delivery = health = archives = undefined;
    policyDraft = undefined;
    token = inviteUrl = "";
    page = firstPage;
    closeEditor();
    $("link").close();
    $("add-integration").onclick = null;
    hideLink();
    for (const id of ["content", "fields", "title", "project-id", "projects", "project-select", "recipient",
      "editor-title", "instructions", "message", "action-error", "as-of"]) $(id).replaceChildren();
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
      if (path === "integrations") {
        const result = await response.json();
        if (request !== controller) return;
        if (result.code === "unauthorized") return signOut("管理员令牌无效，请重新登录。");
        if (!response.ok || result.code) throw new Error(integrationError(result.code, body.action));
        return result;
      }
      if (path === "archives" && body.action === "detail" && response.status === 404) {
        const error = await response.json().catch(() => null);
        if (request !== controller) return;
        if (error?.code === "not_found" && error.resource === "archive") {
          return { project: body.project, missing: true };
        }
        throw new Error("档案接口不可用，请核对团队服务版本和代理配置。");
      }
      if (["permissions", "reports", "governance", "delivery", "workbench", "readiness", "archives"].includes(path) && !response.ok) {
        if (response.status === 409) throw new Error("版本或状态已变动，请刷新后重新核对。");
        if (response.status === 403) throw new Error("当前操作无权限，请核对项目与成员授权。");
        if (response.status === 400 && path === "reports") throw new Error("请核对项目、操作人、操作类型和日期范围。");
        if (response.status === 400 && path === "permissions") throw new Error("请刷新后核对成员的项目角色和可用权限。");
        if (response.status === 400 && path === "delivery") throw new Error(body.action
          ? "请取消后核对任务与交付说明，勿填写凭据。" : "找不到该任务，请刷新工作台。");
        if (response.status === 400 && path === "workbench") throw new Error("请核对项目、任务阶段和搜索内容。");
        if (response.status === 400 && path === "archives") throw new Error("请核对项目、功能键、筛选条件和版本号。");
        if (response.status === 400) throw new Error("请核对有效期、审核理由和所选版本，避免填写敏感信息。");
        throw new TypeError();
      }
      if (path === "library" && !response.ok) {
        const error = await response.json();
        if (request !== controller) return;
        if (error.code === "scope_required") throw new Error(body.action === "policy"
          ? "仍有任务未声明范围。请先让持有人释放或交接，再启用严格范围。" : "任务范围不符合当前项目规范。");
        throw new Error(response.status === 409
          ? "记录已变动，请刷新后重新核对版本。" : response.status === 403 ? "提案人已失去编辑权限，请驳回后重新提交。"
          : "请检查仓库别名、必填项、敏感字段和批次大小。");
      }
      if (response.status === 409) throw new Error("项目、成员或邀请状态冲突。请刷新后核对，已有成员请直接授权。");
      if (response.status === 400) throw new Error("无法处理这些参数。请核对项目、成员、权限或筛选条件。");
      if (!response.ok) throw new TypeError();
      const result = await response.json();
      if (request === controller) return result;
    } catch (error) {
      if (request !== controller) return;
      if (error.constructor === Error) throw error;
      const writing = (["permissions", "delivery"].includes(path) && body.action) || (path === "governance" && ["policy", "review"].includes(body.action)) ||
        (path === "library" && !["list", "compare"].includes(body.action)) || path === "action" || (path === "integrations" && !["list", "catalog"].includes(body.action));
      throw new Error(writing
        ? "未确认操作结果。请取消并刷新，核对状态后再决定是否重试。"
        : "暂时无法连接管理服务。请检查网络和服务器后重试。");
    } finally {
      clearTimeout(timer);
      if (request === controller) request = undefined;
    }
  }

  async function load(next = page, notice = "", refresh = false) {
    if (request || !token) return;
    const leavingDraft = policyDraft && (next.project !== page.project || next.tab !== "govern");
    if (leavingDraft && !window.confirm("项目规范尚未保存，放弃编辑并离开？")) {
      $("project-select").value = page.project;
      return;
    }
    const loggingIn = !data;
    $("login").disabled = $("refresh").disabled = $("workspace").inert = true;
    $("auth-error").textContent = "";
    $("message").textContent = "正在同步…";
    const reporting = next.project && next.tab === "audit";
    const audit = { actor: next.actor || undefined, before: next.history.at(-1) };
    const input = { project: next.project || undefined, taskOffset: next.offset || undefined };
    if (!reporting) Object.assign(input, audit);
    try {
      const checking = next.tab === "readiness";
      const browsing = next.project && next.tab === "archives";
      const result = checking || (browsing && page.project === next.project && !refresh) ? data : await post("data", input);
      if (!result) return;
      const configuring = settings[next.tab] && !checking;
      const config = configuring ? await post("integrations", { action: "list" }) : undefined;
      if (configuring && !config) return;
      const changed = page.project !== next.project || page.tab !== next.tab || page.detail !== next.detail;
      const overview = next.project && next.tab === "overview" && !next.detail;
      const board = overview ? await post("workbench", { project: next.project,
        stage: next.stage || undefined, key: next.exactKey, q: next.q || undefined, offset: next.workOffset || 0 }) : undefined;
      if (overview && !board) return;
      const snapshot = next.detail ? await post("delivery", { project: next.project, key: next.detail }) : undefined;
      if (next.detail && !snapshot) return;
      const records = browsing ? await loadArchives(next) : undefined;
      if (browsing && !records) return;
      if ((board && board.project !== next.project) ||
          (snapshot && (snapshot.project !== next.project || snapshot.key !== next.detail))) {
        throw new Error("返回的项目或任务不匹配，请刷新后重试。");
      }
      // 部署检查独立于项目查询，检查失败时仍可处理项目任务。
      let checks = health;
      if (checking || (overview && (changed || refresh))) {
        checks = await post("readiness", {}).catch(() => null);
        if (checks === undefined) return;
      }
      const shared = next.project && ["library", "govern"].includes(next.tab);
      const details = shared ? await post("library", { action: "list", project: next.project,
        query: next.search || undefined, kind: next.kind || undefined, offset: next.bookOffset || 0,
        taskOffset: next.offset || 0, proposalOffset: next.proposalOffset || 0 }) : undefined;
      if (shared && !details) return;
      const reviewing = next.project && next.tab === "governance";
      const memories = reviewing ? await post("governance", governanceQuery(next)) : undefined;
      if (reviewing && !memories) return;
      const summary = reporting ? await post("reports", { ...audit, project: next.project, action: next.action || undefined,
        from: dayBoundary(next.from), until: dayBoundary(next.through, true) }) : undefined;
      if (reporting && !summary) return;
      if (reporting && summary.project !== next.project) throw new Error("返回的项目不匹配，请刷新后重试。");
      report = summary;
      governance = memories;
      library = details;
      workbench = board;
      delivery = snapshot;
      archives = records;
      health = checks;
      const rangeChanged = reporting && (next.from !== page.from || next.through !== page.through);
      data = result;
      integrations = config;
      const pagingHistory = records?.archive && next.archiveCursors !== page.archiveCursors && next.archiveCursors;
      if (leavingDraft) policyDraft = undefined;
      page = next;
      $("sign-in").hidden = true;
      $("workspace").hidden = $("session").hidden = false;
      $("message").textContent = notice;
      render();
      const refocus = !changed && (next.tab === "audit" || (notice && next.tab === "members"));
      if (records) {
        $("workspace").inert = false;
        const heading = pagingHistory ? $("archive-history") : $("archive-title");
        heading.focus({ preventScroll: true });
        if (changed) window.scrollTo(0, 0);
        else heading.scrollIntoView({ block: "nearest" });
      } else if (changed || loggingIn || reviewing || refocus || board || snapshot) {
        $("workspace").inert = false;
        if (reviewing || refocus || ((board || snapshot) && (notice || !changed))) {
          const focus = notice ? $("message") : board ? $("result-title") : snapshot ? $("delivery-title") : reviewing ? $("memory-heading")
            : rangeChanged ? $("report-title") : $("audit-title");
          focus.tabIndex = -1;
          focus.focus({ preventScroll: true });
          focus.scrollIntoView({ block: "nearest" });
        } else {
          $("title").focus({ preventScroll: true });
          window.scrollTo(0, 0);
        }
      }
    } catch (error) {
      if (loggingIn) {
        signOut(error.message);
      } else {
        $("project-select").value = settings[page.tab] ? "@settings" : page.project;
        if ($("memory-status")) $("memory-status").value = page.memoryStatus || "";
        $("message").replaceChildren(notice + " " + error.message + " 仍显示上次同步的数据。",
          button("重试", () => load(next, notice)));
        $("message").scrollIntoView({ block: "nearest" });
      }
    } finally {
      $("login").disabled = $("refresh").disabled = $("workspace").inert = false;
    }
  }

  function projectButton(project, label, className) {
    const item = button(label, () => load({ ...firstPage, project }), className);
    item.dataset.project = project;
    if (!settings[page.tab] && page.project === project) item.setAttribute("aria-current", "page");
    return item;
  }

  function render() {
    stopMonitor?.();
    stopMonitor = undefined;
    const current = data.projects.find(p => p.project === page.project);
    for (const tab of $("settings").children) {
      if (page.tab === tab.id) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
    $("archives").hidden = $("library").hidden = $("govern").hidden = $("governance").hidden = !current;
    $("overview").textContent = current ? "工作台" : "概览";
    $("audit").textContent = current ? "审计与统计" : "审计记录";
    $("tabs").hidden = $("invite").hidden = !!settings[page.tab];
    $("add-integration").hidden = !integrations || page.tab === "storage";
    $("title").textContent = settings[page.tab] || current?.name || "全部项目";
    $("project-id").textContent = current?.project || "";
    const asOf = page.tab === "readiness" ? health?.checkedAt : archives?.asOf || workbench?.asOf || delivery?.asOf || report?.asOf || data.asOf;
    $("as-of").textContent = asOf ? "同步于 " + date(asOf) : "未能同步";
    $("invite").disabled = !data.projects.length;
    $("projects").replaceChildren(projectButton("", "全部项目", "root"));
    $("project-select").replaceChildren(new Option("全部项目", ""));
    for (const p of data.projects) {
      const item = projectButton(p.project, p.name, "twig");
      item.append(node("small", p.project));
      $("projects").append(item);
      $("project-select").append(new Option(p.name + " · " + p.project, p.project));
    }
    if (settings[page.tab]) {
      const placeholder = new Option("选择团队项目", "@settings");
      placeholder.disabled = true;
      $("project-select").prepend(placeholder);
    }
    $("project-select").value = settings[page.tab] ? "@settings" : page.project;
    for (const tab of $("tabs").children) tab.setAttribute("aria-pressed", String(page.tab === tab.id));
    $("content").replaceChildren();
    if (page.tab === "readiness") renderHealth();
    else if (delivery) renderDelivery();
    else if (workbench) renderWorkbench(current);
    else if (archives) renderArchives();
    else if (page.tab === "library") renderLibrary();
    else if (page.tab === "governance") renderMemories();
    else if (page.tab === "govern") renderGovernance();
    else if (integrations) renderSettings();
    else if (page.tab === "audit") renderAudit();
    else if (page.tab === "members") renderMembers();
    else renderOverview();
  }

  function empty(text, action) {
    const block = node("p", text, "empty");
    if (action) block.append(action);
    $("content").append(block);
  }

  function total(tasks) {
    return Object.values(tasks).reduce((sum, count) => sum + count, 0);
  }

  function progress(tasks, labels = status) {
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
    bar.setAttribute("aria-label", Object.keys(labels).map(key => labels[key] + tasks[key]).join("，"));
    let x = 0;
    for (const key of Object.keys(labels)) {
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

  function renderOverview() {
    if (!data.projects.length) {
      empty("先创建一个项目，再邀请成员或为已有成员授权。", button("新建项目", () => edit("project.add")));
      return;
    }
    const content = $("content");
    const totals = {};
    for (const key of Object.keys(status)) {
      totals[key] = data.projects.reduce((n, p) => n + p.tasks[key], 0);
    }
    const summary = node("section", undefined, "summary");
    const legend = node("div", undefined, "legend");
    for (const key of Object.keys(status)) legend.append(node("span", status[key] + " " + totals[key], key));
    summary.append(node("h2", "任务进展"), legend);
    content.append(summary);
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
  }

  function healthLabel() {
    return !health ? "未能检查" : health.ready ? "正常" : "需处理";
  }

  function renderHealth() {
    const content = $("content");
    const summary = node("div", undefined, "storage-backend");
    summary.append(node("strong", health ? "部署检查" + healthLabel() : "无法读取检查结果", health?.ready ? "enabled" : "blocked"));
    if (health) {
      const backend = health.backend === "sqlite" ? "SQLite" : engines[health.backend] || "未知数据库";
      summary.append(node("span", backend + " · " + date(health.checkedAt)));
    }
    content.append(summary);
    for (const item of health?.checks || []) {
      const row = node("article", undefined, "health-check");
      const info = node("div");
      info.append(node("h3", item.label), node("p", item.advice));
      const passed = item.status === "pass";
      row.append(node("span", passed ? "通过" : "异常", "state " + (passed ? "done" : "blocked")), info);
      content.append(row);
    }
    const hint = node("p", "需要进一步排查时，在服务主机运行 ", "settings-intro");
    hint.append(node("code", "twig team doctor"), "。备份与恢复也仅可在主机执行。");
    content.append(hint, button("重新检查", () => load(page), "secondary"),
      button("查看团队存储", () => $("storage").click()));
  }

  function renderWorkbench(current) {
    const content = $("content");
    const { counts, pending: reviews, total: matches, items, nextOffset, requireReview } = workbench;
    const { project, stage, workOffset = 0, q = page.exactKey || "" } = page;
    content.append($("project-workbench").content.cloneNode(true));
    const completed = counts.ready + counts.confirmed + counts.revoked;
    $("work-summary").textContent = "已完成 " + completed + " / " + total(counts) + (requireReview ? "，完成前须验收" : "");
    if (total(counts)) $("work-stages").before(progress(counts, stages));
    const healthButton = $("health-status");
    healthButton.textContent = "部署健康 · " + healthLabel();
    if (!health?.ready) healthButton.classList.add("blocked");
    healthButton.onclick = () => $("readiness").click();
    const search = $("task-search");
    search.value = q;
    const pick = (stage, q) => load({ ...page, stage, q, exactKey: undefined, workOffset: 0 });
    for (const [name, keys] of [["任务协作", ["todo", "blocked", "active", "handoff"]],
      ["验收交付", ["review", "ready", "confirmed", "revoked"]]]) {
      const group = node("div", undefined, "work-branch");
      group.append(node("strong", name));
      for (const key of keys) {
        const selected = stage === key;
        const filter = button("", () => pick(selected ? undefined : key, search.value.trim()), "stage " + key);
        filter.dataset.stage = key;
        filter.setAttribute("aria-pressed", String(selected));
        filter.append(node("span", stages[key], "state"), node("b", counts[key]));
        group.append(filter);
      }
      $("work-stages").append(group);
    }
    $("review-specs").textContent = "待审规范 " + reviews.proposals;
    $("review-specs").onclick = () => load({ ...firstPage, project, tab: "govern" });
    $("review-memories").textContent = "待审经验 " + reviews.experiences;
    $("review-memories").onclick = () => load({ ...firstPage, project, tab: "governance", memoryStatus: "pending" });
    $("work-inbox").append(resources(current));
    $("result-title").textContent = (page.exactKey ? "指定任务" : stage ? stages[stage] : "全部任务") + " (" + matches + ")";
    search.form.onsubmit = event => {
      event.preventDefault();
      pick(stage, search.value.trim());
    };
    const reset = $("clear-search");
    reset.disabled = !q && !stage && !workOffset;
    search.oninput = () => { reset.disabled = !search.value && !q && !stage && !workOffset; };
    reset.onclick = () => pick();
    if (!items.length) empty(!total(counts) ? "成员可通过 team_task_write 创建任务。"
      : workOffset ? "当前页已无任务，请返回上一页。" : "没有匹配的任务，请切换阶段或重置筛选。");
    const rows = new Map(items.map(task => [task.key, renderWorkTask(task)]));
    monitorRuns(project, rows);
    pager("tasks", workOffset / 20, nextOffset, forward =>
      load({ ...page, workOffset: forward ? nextOffset : workOffset - 20 }));
  }

  function paintRun(line, run) {
    line.hidden = !run;
    if (!run) return line.replaceChildren();
    const steps = { plan: "规划", code: "编码", test: "测试", build: "构建", review: "审查", other: "其他" };
    const states = { running: "执行中", succeeded: "成功", failed: "失败", cancelled: "已取消", stale: "已失联" };
    const problem = run.state === "failed" || run.state === "stale";
    const code = run.exitCode === undefined ? "" : " · 退出码 " + run.exitCode;
    line.replaceChildren(node("strong", steps[run.step] + " · " + states[run.state], problem ? "blocked" : ""),
      node("span", run.member + code + " · 最后上报 " + new Date(run.updatedAt).toLocaleString("zh-CN", { hour12: false })));
    if (run.state === "stale") line.append(node("span", "租约失效或心跳超时，请向执行人确认"));
  }

  // Poll only the visible task keys. Keep the task snapshot, focus, filters and open reviews intact.
  function monitorRuns(project, rows) {
    $("run-monitor").hidden = !rows.size;
    const toggle = $("run-toggle"), label = $("run-time");
    let timer, active;
    function pause() {
      clearInterval(timer);
      active?.abort();
      active = timer = undefined;
    }
    function stop() {
      document.removeEventListener("visibilitychange", syncVisibility);
      pause();
      toggle.setAttribute("aria-pressed", "false");
      toggle.textContent = "自动刷新执行状态";
      label.textContent = "仅更新本页执行状态，每 30 秒一次";
    }
    function syncVisibility() {
      // Invalidate any response captured before hiding, even when fetch has resolved.
      pause();
      if (document.hidden) return;
      label.textContent = "正在核对执行状态…";
      timer = setInterval(refresh, 30000);
      refresh();
    }
    async function refresh() {
      if (document.hidden || active || request || !token) return;
      const controller = active = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch("/admin/runs", {
          method: "POST", credentials: "omit", cache: "no-store", redirect: "error", signal: controller.signal,
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ project, keys: [...rows.keys()] }),
        });
        if (controller !== active) return;
        if (response.status === 401) return signOut("管理员令牌已失效，请重新登录。");
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (controller !== active) return;
        if (result.project !== project) throw new Error();
        const latest = new Map(result.items.map(run => [run.key, run]));
        for (const [key, line] of rows) paintRun(line, latest.get(key));
        label.textContent = "执行状态更新于 " + new Date(result.asOf).toLocaleTimeString("zh-CN", { hour12: false })
          + " · 任务和租约请点右上角刷新";
      } catch {
        if (controller === active) label.textContent = "更新失败，保留上次状态，30 秒后重试";
      } finally {
        clearTimeout(timeout);
        if (controller === active) active = undefined;
      }
    }
    stopMonitor = stop;
    toggle.onclick = () => {
      if (toggle.getAttribute("aria-pressed") === "true") return stop();
      toggle.setAttribute("aria-pressed", "true");
      toggle.textContent = "停止自动刷新";
      document.addEventListener("visibilitychange", syncVisibility);
      syncVisibility();
    };
  }

  function renderWorkTask(task) {
    const row = node("article", undefined, "task-row");
    const info = node("div");
    const who = task.to ? "交给 " + task.to : task.owner || (task.state === "done" ? task.author : "未分配");
    info.append(node("h3", task.title), node("small", (task.kind === "plan" ? "计划 " : "") +
      task.key + " · v" + task.revision + " · " + who));
    info.append(archiveButton(task, { ...firstPage, project: page.project, tab: "archives", fromWorkbench: page }));
    if (task.blockedBy.length) {
      const waiting = node("div", "等待", "depends");
      for (const key of task.blockedBy) waiting.append(button(key, () => load({ ...page, detail: key })));
      info.append(waiting);
    }
    if (task.scope) info.append(node("p", task.scope.join("、"), "muted"));
    const run = node("div", undefined, "run-summary muted");
    paintRun(run, task.run);
    info.append(run);
    if (task.expiresAt) {
      const soon = Date.parse(task.expiresAt) - Date.parse(workbench.asOf) <= 300000;
      info.append(node("p", (soon ? "即将到期 " : "租约到期 ") + date(task.expiresAt), soon ? "blocked" : "muted"));
    }
    if (task.gate || task.progress) {
      const detail = node("details");
      detail.open = page.stage === "review" || page.exactKey === task.key || page.q === task.key;
      detail.append(node("summary", task.gate ? "进度与验收" : "查看进度"), node("p", task.progress || "尚未提交进度"));
      if (task.gate) appendGate(detail, task, workbench.policyRevision, workbench.specStamp);
      info.append(detail);
    }
    const inspect = button(task.state === "done" ? "核对交付" : "查看详情",
      () => load({ ...page, detail: task.key }), task.stage === "ready" ? "secondary" : "quiet");
    inspect.setAttribute("aria-label", inspect.textContent + " " + task.title);
    row.append(node("span", stages[task.stage], "state " + task.stage), info, inspect);
    $("content").append(row);
    return run;
  }

  const archiveStatuses = ["待澄清", "待确认", "排队中", "开发中", "验证中", "阻塞", "已完成"];
  const archiveFields = {
    title: "标题", status: "状态", requirements: "需求与方案", contract: "功能契约",
    progress: "当前进度", decisions: "决策记录", checklist: "验收清单", sessions: "会话记录",
  };

  function archiveButton(item, target) {
    const open = button("查看档案", () => load({ ...target, archiveKey: item.key }), "quiet archive-open");
    open.setAttribute("aria-label", "查看档案 " + item.title + " " + item.key);
    return open;
  }

  async function loadArchives({ project, archiveKey: key, revision, compareRevision, archiveCursors, historyHead,
    archiveQuery: q, archiveStatus: status, archiveOffset: offset }) {
    // Pin the first page too. A concurrent save must not displace a revision on the way back.
    const before = archiveCursors?.at(-1) ?? (historyHead ? historyHead + 1 : undefined);
    const result = await post("archives", key
      ? { action: "detail", project, key, revision, compareRevision, before }
      : { action: "index", project, q, status, offset });
    if (!result || result.missing) return result;
    const matches = (item, version) => item?.project === project && item.key === key && item.revision === version;
    if (result.project !== project || (result.spec && (result.spec.project !== project || result.spec.key !== "workflow")) ||
        (key && (!matches(result.archive, revision ?? result.latestRevision) ||
          (compareRevision ? !matches(result.compare, compareRevision) : result.compare) ||
          result.history.items.some(item => item.key !== key)))) {
      throw new Error("返回的项目、功能键或版本不匹配，请刷新后重试。");
    }
    return result;
  }

  function archiveMeta(item) {
    return "v" + item.revision + " · " + item.author + " · " + date(item.createdAt);
  }

  function renderArchiveIndex() {
    const { spec, items, nextOffset } = archives;
    const { archiveQuery, archiveStatus, archiveOffset = 0 } = page;
    const content = $("content");
    content.append($("archive-index").content.cloneNode(true));
    const workflow = $("archive-spec");
    if (spec) {
      workflow.firstElementChild.append(node("small", "　" + archiveMeta(spec)));
      workflow.append(node("pre", spec.content, "archive-text"));
    } else workflow.append(node("p", "项目尚未发布 workflow 规范。"));
    const search = $("archive-search"), filter = $("archive-status");
    for (const value of archiveStatuses) filter.append(new Option(value, value));
    filter.value = archiveStatus || "";
    search.value = archiveQuery || "";
    search.form.onsubmit = event => {
      event.preventDefault();
      load({ ...page, archiveOffset: 0, archiveQuery: search.value.trim() || undefined, archiveStatus: filter.value || undefined });
    };
    $("archive-reset").onclick = () => $("archives").click();
    if (!items.length) empty(archiveOffset ? "当前页已无档案，请返回上一页。"
      : archiveStatus || archiveQuery ? "没有匹配的档案，请调整搜索条件或重置。"
      : "尚无功能档案。成员可通过 team_archive_write 创建第一份档案。");
    for (const item of items) {
      const row = node("article", undefined, "task-row");
      const state = item.status === "阻塞" ? "blocked" : item.status === "已完成" ? "done"
        : ["开发中", "验证中"].includes(item.status) ? "active" : "todo";
      const name = node("div");
      name.append(node("h3", item.title), node("small", item.key + " · " + archiveMeta(item)));
      row.append(node("span", item.status, "state " + state), name, archiveButton(item, page));
      content.append(row);
    }
    pager("archives", archiveOffset / 20, nextOffset, forward =>
      load({ ...page, archiveOffset: forward ? nextOffset : archiveOffset - 20 }));
  }

  // Compare by Unicode code point. Highlight one span per field, even for very long documents.
  function archiveChange(oldText, newText) {
    const a = Array.from(oldText), b = Array.from(newText);
    const limit = Math.min(a.length, b.length);
    let start = 0, end = 0;
    while (start < limit && a[start] === b[start]) start++;
    while (start + end < limit && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    return [a.slice(0, start).join(""), a.slice(start, a.length - end).join(""),
      b.slice(start, b.length - end).join(""), b.slice(b.length - end).join("")];
  }

  function renderArchiveDiff(older, newer) {
    const root = node("section", undefined, "archive-diff");
    const heading = node("div", undefined, "section-title");
    const spaces = check("显示空白符");
    heading.append(node("h3", "v" + older.revision + " 与 v" + newer.revision + " 的差异"), spaces);
    const fields = node("div");
    root.append(heading, node("p", "仅显示有变化的字段。每个字段从首处到末处改动合并高亮，中间可能包含未改动的内容。", "muted"), fields);
    function paint() {
      fields.replaceChildren();
      const visible = text => spaces.firstChild.checked
        ? text.replaceAll(" ", "·").replaceAll("\t", "⇥").replaceAll("\r", "␍").replaceAll("\n", "↵\n") : text;
      for (const [key, name] of Object.entries(archiveFields)) {
        const before = older[key] ?? older.documents[key], after = newer[key] ?? newer.documents[key];
        if (before === after) continue;
        const [prefix, removed, added, suffix] = archiveChange(before, after);
        const field = node("section", undefined, "archive-change");
        const bar = node("div", undefined, "work-head");
        bar.append(node("h4", name));
        field.append(bar);
        for (const [record, part, kind, label] of [[older, removed, "old", "旧"], [newer, added, "new", "新"]]) {
          const side = node("div", undefined, "archive-" + kind);
          const text = node("pre", undefined, "archive-text");
          const mark = node("mark", visible(part));
          text.append(visible(prefix), mark, visible(suffix));
          side.append(node("strong", label + " v" + record.revision), text);
          field.append(side);
          if (part && (prefix.length > 360 || prefix.split("\n", 10).length >= 10)) {
            mark.tabIndex = -1;
            bar.append(button("定位" + label + "版改动", () => {
              mark.focus({ preventScroll: true });
              mark.scrollIntoView({ block: "start" });
            }));
          }
        }
        fields.append(field);
      }
      if (!fields.childElementCount) fields.append(node("p", "两个版本的标题、状态和六份正文均相同。"));
    }
    spaces.onchange = paint;
    paint();
    $("content").append(root);
  }

  function renderArchives() {
    if (!page.archiveKey) return renderArchiveIndex();
    const { archive, compare, latestRevision, history } = archives;
    const { project, archiveQuery, archiveStatus, archiveOffset, fromWorkbench, archiveCursors = [] } = page;
    const content = $("content");
    const bar = node("div", undefined, "work-head");
    bar.append(button("返回档案列表", () => load({ ...firstPage, project, tab: "archives",
      archiveQuery, archiveStatus, archiveOffset }), "secondary"));
    if (fromWorkbench) bar.append(button("返回工作台", () => load(fromWorkbench)));
    const heading = node("h2", archive?.title ?? page.archiveKey);
    heading.id = "archive-title";
    heading.tabIndex = -1;
    content.append(bar, heading);
    const read = (revision, compareRevision) => load({ ...page, revision, compareRevision,
      historyHead: revision ? page.historyHead : undefined,
      archiveCursors: revision ? page.archiveCursors : undefined });
    if (archives.missing) {
      empty(page.revision ? "找不到指定的档案版本。" : "该功能键尚无团队档案。成员可通过 team_archive_write 创建档案。");
      if (page.revision) bar.append(button("查看最新版", () => read()));
      return;
    }
    if (page.revision || compare) bar.append(button("查看最新版", () => read()));
    bar.append(button("版本历史", () => {
      $("archive-history").focus();
      $("archive-history").scrollIntoView();
    }));
    const info = node("div", undefined, "work-head archive-meta");
    info.append(node("strong", archive.status), node("span", archive.key + " · " + archiveMeta(archive), "muted"),
      node("small", "最新 v" + latestRevision + " · 只读"));
    content.append(info);
    if (latestRevision > 1) {
      content.append($("archive-versions").content.cloneNode(true));
      const old = $("archive-old"), recent = $("archive-new");
      old.max = latestRevision - 1;
      recent.max = latestRevision;
      old.value = compare?.revision ?? Math.max(1, archive.revision - 1);
      recent.value = Math.max(2, archive.revision);
      old.form.oninput = () => recent.setCustomValidity("");
      old.form.onsubmit = event => {
        event.preventDefault();
        if (old.valueAsNumber >= recent.valueAsNumber) {
          recent.setCustomValidity("新版本号须大于旧版本号。");
          return recent.reportValidity();
        }
        read(recent.valueAsNumber, old.valueAsNumber);
      };
      if (compare) old.form.append(button("退出比较", () => read(archive.revision)));
    }
    if (compare) renderArchiveDiff(compare, archive);
    else {
      for (const [field, name] of Object.entries(archiveFields)) {
        if (!(field in archive.documents)) continue;
        const doc = node("details", undefined, "archive-doc");
        doc.open = field === "requirements";
        doc.append(node("summary", name), node("pre", archive.documents[field], "archive-text"));
        content.append(doc);
      }
    }
    const title = node("h2", "版本历史");
    title.id = "archive-history";
    title.tabIndex = -1;
    content.append(title);
    if (page.historyHead && latestRevision > page.historyHead) {
      content.append(node("p", "当前列表截至 v" + page.historyHead + "，已有新修订。", "muted"),
        button("更新至 v" + latestRevision, () => read(), "secondary"));
    }
    for (const item of history.items) {
      const row = node("div", undefined, "leaf archive-revision");
      const meta = node("div");
      meta.append(node("strong", archiveMeta(item)), node("p", item.revision === 1 ? "首次创建"
        : item.changed.map(field => archiveFields[field]).join("、") || "内容未变", "muted"));
      row.append(meta);
      const v = item.revision, current = archive.revision;
      if (v === current && !compare) row.append(node("span", "正在阅读", "enabled"));
      else row.append(button("阅读 v" + v, () => read(v)));
      if (v !== current) {
        const diff = button("与 v" + current + " 比较", () => read(Math.max(v, current), Math.min(v, current)), "secondary");
        diff.setAttribute("aria-label", "v" + v + " 与 v" + current + " 比较");
        row.append(diff);
      }
      content.append(row);
    }
    pager("archive-history", archiveCursors.length, history.nextBefore, forward => load({ ...page,
      revision: archive.revision, historyHead: page.historyHead ?? latestRevision,
      archiveCursors: forward ? [...archiveCursors, history.nextBefore] : archiveCursors.slice(0, -1) }));
  }

  function renderDelivery() {
    const content = $("content");
    const { key, title, kind, tasks, dependencies, history, status: state } = delivery;
    const plan = kind === "plan";
    const bar = node("div", undefined, "section-title");
    const back = button("返回工作台", () => load({ ...page, detail: undefined }), "secondary", "back-workbench");
    bar.append(back, node("span", stages[state] || "尚未完成", "state " + (stages[state] ? state : "active")));
    const heading = node("h2", title);
    heading.id = "delivery-title";
    const meta = (plan ? "计划 " : "任务 ") + key + " · 规范 v" + delivery.policyRevision +
      (delivery.requireReview ? "，当前要求验收" : "，当前可自由提交");
    const intro = node("div", undefined, "delivery-head");
    intro.append(heading, node("p", meta, "muted"));
    if (delivery.rulesChanged) intro.append(node("p", "创建计划后规范已变化，请核对历史依据。", "blocked"));
    if (state === "confirmed" && history[0]?.snapshot !== delivery.snapshot) {
      intro.append(node("p", "确认后资料已变化，请复核交付记录。", "blocked"));
    }
    content.append(bar, intro);
    if (dependencies.length) {
      const outside = node("div", plan ? "计划外依赖" : "前置依赖", "depends");
      for (const dep of dependencies) {
        outside.append(node("span", dep.key + " v" + dep.revision + (dep.done ? " 已完成" : " 未完成"),
          dep.done ? "enabled" : "blocked"));
      }
      content.append(outside);
    }
    if (plan) content.append(node("h2", "计划任务 · 已完成 " + tasks.filter(t => t.state === "done").length + " / " + tasks.length));
    const review = { none: "无验收记录", approved: "已通过验收", rejected: "验收已退回", stale: "验收已过期" };
    for (const task of tasks) {
      const row = node("div", undefined, "leaf delivery-task");
      const who = task.to ? "交给 " + task.to : task.owner || task.author;
      row.append(node("small", [status[task.state], who, task.key, "v" + task.revision, date(task.createdAt)].join(" · ")));
      if (plan) row.append(node("h3", task.title));
      if (plan && task.dependsOn.length) row.append(node("p", "依赖 " + task.dependsOn.join("、"), "muted"));
      if (task.blockedBy.length) row.append(node("p", "等待 " + task.blockedBy.join("、"), "blocked"));
      if (task.scope.length) row.append(node("p", "范围 " + task.scope.join("、"), "muted"));
      row.append(node("p", "任务进度　" + (task.progress || "暂无")));
      const record = task.progressRecord;
      if (record) row.append(node("small", "共享进度 v" + record.revision + " · " + record.author + " · " + date(record.createdAt)),
        memoryText(record.content));
      row.append(node("p", review[task.review] + (task.reviewRevision ? " v" + task.reviewRevision : ""),
        ["stale", "rejected"].includes(task.review) ? "blocked" : "muted"));
      if (task.evidence) row.append(memoryText(task.evidence));
      if (task.state === "active") {
        row.append(button("查看进度与验收", () => load({ ...firstPage, project: page.project, exactKey: task.key })));
      }
      content.append(row);
    }
    content.append(node("h2", "交付记录"));
    if (!history.length) content.append(node("p", "尚无交付记录。", "muted"));
    for (const event of history) {
      const row = node("div", undefined, "leaf");
      row.append(node("strong", actions["delivery." + event.action]), node("small", "　v" + event.revision + " · " + date(event.createdAt)));
      if (event.note) row.append(memoryText(event.note));
      content.append(row);
    }
    if (delivery.hasMoreHistory) content.append(node("p", "仅显示最近 20 次记录。", "muted"));
    const footer = node("div", undefined, "delivery-decision");
    if (!delivery.canConfirm && !delivery.canRevoke) footer.append(node("p", "所有任务与前置依赖完成后，才可确认交付。"));
    else {
      const action = delivery.canConfirm ? "delivery.confirm" : "delivery.revoke";
      const command = button(actions[action], () => edit(action, delivery), delivery.canConfirm ? "primary" : "secondary danger");
      command.dataset.action = action;
      footer.append(node("p", "只记录本次" + (plan ? "计划" : "任务") + "的交付决定，不会更改任务状态或触发部署。"), command);
    }
    content.append(footer);
  }

  function actionButton(label, action, item, danger = false) {
    const control = button(label, () => edit(action, item), danger ? "quiet danger" : "quiet");
    control.dataset.action = action;
    control.dataset.member = item.member;
    control.setAttribute("aria-label", [label, item.member, item.project].filter(Boolean).join(" · "));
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
          actionButton("改角色", "grant", permission), actionButton("操作权限", "permissions", permission),
          actionButton("移除", "ungrant", permission, true));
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

  const categories = { stack: "技术栈", rule: "规则", archive: "历史档案", api: "接口", table: "数据表", impact: "影响分析" };

  async function libraryAction(command, success) {
    if (!token || request) return;
    const origin = page;
    $("message").textContent = "正在核对…";
    $("workspace").inert = $("refresh").disabled = true;
    try {
      const body = { project: page.project, ...command };
      if (new TextEncoder().encode(JSON.stringify(body)).length > 256 * 1024) throw new Error("这批内容超过 256 KiB，请减少条目。");
      const result = await post("library", body);
      if (!result || origin !== page) return;
      $("message").textContent = "";
      if (command.action === "policy") policyDraft = undefined;
      if (typeof success === "function") success(result);
      else await load({ ...page, bookOffset: 0, proposalOffset: 0 }, success);
    } catch (e) {
      $("message").textContent = e.message;
      $("message").scrollIntoView({ block: "nearest" });
    } finally {
      $("workspace").inert = $("refresh").disabled = false;
    }
  }

  function check(label, checked = false) {
    const wrap = node("label", undefined, "tick");
    const input = node("input");
    input.type = "checkbox";
    input.checked = checked;
    wrap.append(input, label);
    return wrap;
  }

  function shelf(item) {
    const entry = node("div", undefined, "leaf");
    entry.append(node("small", categories[item.kind] + "  /  " + item.repo + "  /  " + item.source),
      node("h3", item.title), node("p", item.summary));
    return entry;
  }

  function scanPreview() {
    const box = node("details", undefined, "review-panel");
    const file = node("input");
    file.type = "file";
    file.accept = ".json,application/json";
    file.setAttribute("aria-label", "选择本地扫描预览");
    const area = node("div");
    box.append(node("summary", "导入本地扫描结果"), node("p", "在本机运行以下命令，按需增加 --query 缩小范围。文件先在浏览器内预览，仅勾选项会发送至当前服务器。"),
      node("code", "twig team scan backend=./server frontend=./web --json > preview.json"), file, area);
    file.onchange = async () => {
      area.replaceChildren();
      const selected = file.files[0];
      if (!selected) return;
      try {
        if (selected.size > 16 * 1024 * 1024) throw new Error();
        const report = JSON.parse(await selected.text());
        if (file.files[0] !== selected || !area.isConnected) return;
        if (report.version !== 1 || report.preview !== true || !Array.isArray(report.items) ||
          !report.items.every(x => x && Object.hasOwn(categories, x.kind) &&
            ["repo","title","summary","source"].every(k => typeof x[k] === "string"))) throw new Error();
        const entries = report.items.map(({ kind, repo, title, summary, source }) => ({ kind, repo, title, summary, source }));
        if (!entries.length) return area.append(node("p", "这次扫描没有匹配条目。"));
        const selectedItems = new Set();
        const filter = node("input");
        filter.type = "search";
        filter.placeholder = "过滤本地预览";
        filter.setAttribute("aria-label", filter.placeholder);
        const list = node("div", undefined, "preview-list");
        const comparison = node("div");
        const count = node("p", "", "muted");
        const compare = button("发送选中项并核对版本", () => {
          const items = [...selectedItems];
          libraryAction({ action: "compare", items }, rows => {
            comparison.replaceChildren(node("h3", "即将共享到 " + page.project));
            const updates = items.map((item, i) => {
              const { prior, expectedRevision } = rows[i];
              const row = shelf(item);
              row.append(node("strong", prior?.active ? "替换第 " + expectedRevision + " 版" : prior ? "重新启用" : "新增"));
              if (prior?.active) row.append(node("p", "原文  " + prior.summary, "muted"));
              comparison.append(row);
              return { ...item, expectedRevision };
            });
            comparison.append(button("确认共享 " + items.length + " 条", () =>
              libraryAction({ action: "import", confirmed: true, items: updates }, "已将选中条目写入团队知识库。"), "primary"));
            comparison.scrollIntoView({ block: "nearest" });
          });
        }, "secondary");
        function sync() {
          comparison.replaceChildren();
          count.textContent = "共 " + entries.length + " 条，已选 " + selectedItems.size + " 条。每批最多 50 条，请排除凭据和个人信息。";
          compare.disabled = !selectedItems.size || selectedItems.size > 50;
        }
        filter.oninput = () => {
          list.replaceChildren();
          const q = filter.value.toLowerCase().trim();
          const matches = entries.filter(item => Object.values(item).join(" ").toLowerCase().includes(q));
          for (const item of matches.slice(0, 100)) {
            const row = shelf(item);
            const mark = check("选取", selectedItems.has(item));
            mark.onchange = e => { if (e.target.checked) selectedItems.add(item); else selectedItems.delete(item); sync(); };
            row.append(mark);
            list.append(row);
          }
          if (matches.length > 100) list.append(node("p", "仅展示前 100 个匹配项，请继续筛选。"));
          if (!matches.length) list.append(node("p", "没有匹配条目。"));
        };
        sync();
        filter.oninput();
        area.append(filter, list, count, compare, comparison);
      } catch {
        if (file.files[0] !== selected || !area.isConnected) return;
        area.textContent = "请选择有效的 twig team scan JSON 文件，大小不超过 16 MiB。";
      }
    };
    return box;
  }

  function renderLibrary() {
    const content = $("content");
    const form = node("form", undefined, "book-search");
    const search = node("input");
    search.type = "search";
    search.value = page.search || "";
    search.placeholder = "查接口、表名、来源或规则";
    search.setAttribute("aria-label", search.placeholder);
    const kind = node("select");
    kind.setAttribute("aria-label", "知识类型");
    kind.append(new Option("全部类型", ""));
    for (const [value, title] of Object.entries(categories)) kind.append(new Option(title, value));
    kind.value = page.kind || "";
    form.append(search, kind, node("button", "搜索", "primary"));
    form.onsubmit = e => { e.preventDefault(); load({ ...page, search: search.value.trim(), kind: kind.value, bookOffset: 0 }); };
    content.append(scanPreview(), node("h2", "已审核的知识"), form);
    if (!library.items.length) empty("没有匹配的知识。可更换关键词，或从上方导入扫描预览。");
    for (const item of library.items) {
      const row = shelf(item);
      row.append(node("small", "第 " + item.revision + " 版 · " + date(item.createdAt)),
        button("停用", () => {
          if (confirm("停用「" + item.title + "」？成员将无法在当前知识库检索到它，历史仍保留。"))
            libraryAction({ action: "retire", key: item.key, expectedRevision: item.revision }, "已停用该条目。");
        }, "quiet danger"));
      content.append(row);
    }
    const n = page.bookOffset || 0;
    pager("books", n / 10, library.nextOffset, forward => load({ ...page, bookOffset: n + (forward ? 10 : -10) }));
  }

  const memoryStatus = { pending: "待审核", published: "已发布", rejected: "已退回", merged: "已合并", retired: "已停用" };
  const memoryCategory = { pitfall: "踩坑记录", practice: "实践经验", decision: "决策" };
  const relations = { similar: "相似", conflict: "冲突", duplicate: "重复" };
  const decisions = { publish: "发布", reject: "退回", merge: "合并", retire: "停用", revalidate: "复核通过", rollback: "恢复为待审核" };

  function governanceQuery({ project, context, memoryStatus, memoryOffset = 0 }) {
    if (context?.action === "history") return { project, action: "history", key: context.item.key, offset: context.offset };
    if (context?.action === "merge") return { project, action: "list", status: "published", offset: context.offset };
    return { project, action: "list", status: memoryStatus || undefined, offset: memoryOffset };
  }

  function memoryText(text) {
    if (text.length <= 240 && text.split("\n").length <= 5) return node("p", text);
    const full = node("details", undefined, "memory-text");
    const preview = Array.from(text.replace(/\s+/g, " ")).slice(0, 100).join("");
    const summary = node("summary", "查看全文");
    summary.prepend(node("span", preview + "… "));
    full.ontoggle = () => { summary.lastChild.textContent = full.open ? "收起全文" : "查看全文"; };
    full.append(summary, node("p", text));
    return full;
  }

  function memoryRow(item) {
    const row = node("section", undefined, "leaf memory");
    const meta = node("div", undefined, "resources");
    meta.append(node("strong", memoryStatus[item.status], item.status === "published" && !item.stale ? "enabled" : ""),
      node("span", memoryCategory[item.category]), node("span", "第 " + item.revision + " 版"));
    if (page.context?.action === "history" && item.createdAt) meta.append(node("span", date(item.createdAt)));
    if (item.status === "pending" || item.status === "published") {
      meta.append(item.stale ? node("span", "已失效", "blocked") : node("span", "到期 " + date(item.expiresAt)));
    }
    row.append(meta, node("h3", item.title), memoryText(item.content),
      node("small", item.author + " 提交，任务 " + item.task + "，来源 " + item.source));
    if (item.knowledge) row.append(node("small", "关联知识第 " + item.knowledge.revision + " 版 " + item.knowledge.key));
    if (item.knowledge && item.currentKnowledgeRevision !== undefined && item.currentKnowledgeRevision !== item.knowledge.revision) {
      const history = page.context?.action === "history";
      row.append(node("small", item.currentKnowledgeRevision
        ? "当前知识已更新至第 " + item.currentKnowledgeRevision + " 版。" + (history ? "恢复时将关联当前版本。" : "请核对后再复核。")
        : history ? "关联知识已停用，无法恢复。" : "关联知识已停用，无法复核。", "blocked"));
    }
    if (page.context) row.append(node("small", "编号 " + item.key));
    if (item.reason) row.append(node("p", "审核理由　" + item.reason));
    if (item.target) row.append(node("small", "已合并至 " + item.target + " 第 " + item.targetRevision + " 版"));
    if (item.restoreRevision) row.append(node("small", "恢复自第 " + item.restoreRevision + " 版"));
    return row;
  }

  function memoryEvidence(row, item) {
    const evidence = node("details");
    const score = node("summary", "质量评分 " + item.score + " / 100");
    const matches = item.matches;
    for (const [key, label] of Object.entries(relations)) {
      const count = matches.filter(m => m.relation === key).length;
      if (count) score.append(node("span", label + " " + count, key === "conflict" ? "blocked" : ""));
    }
    const breakdown = node("ul", undefined, "muted");
    for (const line of item.breakdown) breakdown.append(node("li", line));
    evidence.append(score, breakdown, node("small", "编号 " + item.key));
    if (item.status === "pending") {
      evidence.append(node("p", "仅比对最近 60 条记忆，最多显示 5 条可能相关的内容。请人工核对。", "muted"));
    }
    for (const match of matches) {
      const pair = node("div", undefined, "memory-match");
      pair.append(node("small", relations[match.relation] + " / " + memoryStatus[match.status] + " / 第 " + match.revision + " 版"),
        node("h3", match.title), memoryText(match.content), node("small", match.key));
      evidence.append(pair);
    }
    row.append(evidence);
  }

  function renderMemories() {
    const { items, policy, nextOffset } = governance;
    const { context, memoryOffset = 0 } = page;
    const history = context?.action === "history";
    const content = $("content");
    const bar = node("div", undefined, "section-title memory-bar");
    const heading = node("h2", history ? "版本历史" : context ? "选择合并目标" : "知识治理");
    heading.id = "memory-heading";
    bar.append(heading);
    if (context) {
      bar.append(button("返回列表", () => load({ ...page, context: undefined }), "secondary"));
      content.append(bar);
      if (!history) content.append(memoryRow(context.item));
      content.append(node("p", history
        ? "当前选择「" + context.item.title + "」第 " + context.item.revision + " 版。恢复旧版本后需重新审核。"
        : "请选择一条有效的已发布记忆。合并后保留目标正文，待审条目标为已合并。", "muted"));
    } else {
      const info = node("div");
      info.append(node("strong", "自动记忆" + (policy.enabled ? "已开启" : "已关闭")),
        node("p", policy.enabled ? "有效期 " + policy.ttlDays + " 天。交接或完成任务前，Agent 须提炼经验或说明跳过原因。"
          : "暂停采集和推荐，仍可管理历史记忆。", "muted"));
      const panel = node("div", undefined, "section-title review-panel memory-bar");
      panel.append(info, button("记忆设置", () => edit("policy", policy), "secondary"));
      const filter = node("select");
      filter.id = "memory-status";
      filter.setAttribute("aria-label", "审核状态");
      filter.append(new Option("全部状态", ""));
      for (const [value, title] of Object.entries(memoryStatus)) filter.append(new Option(title, value));
      filter.value = page.memoryStatus || "";
      filter.onchange = () => load({ ...page, memoryStatus: filter.value, memoryOffset: 0 });
      bar.append(filter);
      content.append(panel, bar);
    }
    if (!items.length) empty(history ? "暂无版本记录。" : context ? "暂无已发布记忆。"
      : page.memoryStatus ? "当前状态下没有记忆，请切换审核状态。"
      : policy.enabled ? "暂无记忆。Agent 提交的内容会出现在这里。" : "暂无记忆。可在记忆设置中开启自动记忆。");
    for (const item of items) {
      const row = memoryRow(item);
      const controls = node("div", undefined, "integration-buttons");
      const decide = (decision, style = "secondary") => {
        const current = context?.item || item;
        const control = button(decisions[decision], () => edit("review", { decision, current, item }), style);
        control.setAttribute("aria-label", decisions[decision] + " " + item.title + " 第 " + item.revision + " 版");
        controls.append(control);
      };
      const open = action => load({ ...page, context: { action, item, offset: 0 } });
      if (history) {
        if (item.revision < context.item.revision && item.status !== "merged" && item.currentKnowledgeRevision !== 0) decide("rollback");
      } else if (context) {
        if (item.status === "published" && !item.stale && item.key !== context.item.key) decide("merge");
      } else {
        memoryEvidence(row, item);
        if (item.status === "pending") {
          if (item.authorEligible === false) row.append(node("p", "原作者已失去项目编辑权限，无法发布或合并。", "blocked"));
          else if (item.stale) row.append(node("p", "有效期已过或项目规范、关联知识有变。请退回后重新提交。", "blocked"));
          else {
            decide("publish");
            const merge = button("选择合并目标", () => open("merge"));
            merge.setAttribute("aria-label", "选择合并目标 " + item.title);
            controls.append(merge);
          }
          decide("reject", "quiet danger");
        } else if (item.status === "published") {
          if (item.stale) row.append(node("p", "有效期已过或项目规范、关联知识有变。已暂停推荐，请复核。", "blocked"));
          if (item.currentKnowledgeRevision !== 0) decide("revalidate");
          decide("retire", "quiet danger");
        }
        const versions = button("版本历史", () => open("history"));
        versions.setAttribute("aria-label", "版本历史 " + item.title);
        controls.append(versions);
      }
      if (controls.childElementCount) row.append(controls);
      content.append(row);
    }
    if (context && !history && items.length && !items.some(item => item.status === "published" && !item.stale)) {
      empty(nextOffset == null ? "本页没有有效的合并目标。" : "本页没有有效的合并目标，请查看下一页。");
    }
    const offset = context?.offset ?? memoryOffset;
    pager("memories", offset / 10, nextOffset, forward => {
      const next = forward ? nextOffset : offset - 10;
      load(context ? { ...page, context: { ...context, offset: next } } : { ...page, memoryOffset: next });
    });
  }

  function editMemory(action, options) {
    const fields = $("fields");
    pending.project = page.project;
    if (action === "policy") {
      pending.expectedRevision = options.revision;
      $("editor-title").textContent = "记忆设置";
      $("submit").textContent = "保存设置";
      const enabled = check("开启自动记忆", options.enabled);
      enabled.firstChild.name = "enabled";
      const label = node("label", "有效期（天，1 至 365）");
      const days = node("input");
      Object.assign(days, { type: "number", name: "ttlDays", min: 1, max: 365, value: options.ttlDays, required: true });
      label.append(days);
      fields.append(enabled, label);
      return "项目 " + page.project + " 开启后，Agent 在交接或完成任务前须提炼一条可共享的经验，或说明跳过原因。请勿提交对话、源码或凭据。仅推荐已发布且有效的记忆。关闭后停止采集和推荐，保留历史记录。";
    }
    const { decision, current, item } = options;
    Object.assign(pending, { decision, key: current.key, expectedRevision: current.revision });
    $("editor-title").textContent = $("submit").textContent = decisions[decision];
    let hint = "项目 " + page.project + "，第 " + current.revision + " 版「" + current.title + "」（" + current.key + "）。";
    if (decision === "merge") {
      Object.assign(pending, { target: item.key, targetRevision: item.revision });
      hint += "将合并至「" + item.title + "」第 " + item.revision + " 版（" + item.key + "），保留目标正文。";
    } else if (decision === "rollback") {
      pending.restoreRevision = item.revision;
      hint += "将恢复第 " + item.revision + " 版的内容，需重新审核。";
    } else if (decision === "revalidate") {
      pending.reviewStamp = current.reviewStamp;
      hint += "请核对当前规范和关联知识。复核后将更新绑定版本和有效期。";
    }
    if (decision === "merge" || decision === "rollback") {
      fields.append(node("p", decision === "merge" ? "合并后保留的正文" : "将恢复的正文", "muted"), memoryText(item.content));
    }
    const label = node("label", "审核理由（最多 512 字）");
    const reason = node("textarea");
    Object.assign(reason, { name: "reason", maxLength: 512, rows: 3, required: true });
    reason.oninput = () => reason.setCustomValidity(reason.value.trim() ? "" : "请填写审核理由。");
    label.append(reason);
    fields.append(label);
    return hint;
  }

  function renderGovernance() {
    const content = $("content");
    const p = library.policy;
    const panel = node("details", undefined, "review-panel");
    panel.open = !p.revision;
    const edited = () => { policyDraft = panel; };
    panel.addEventListener("input", edited);
    panel.addEventListener("change", edited);
    panel.append(node("summary", "项目规范 · " + (p.requireScope ? "须声明范围" : "范围可选") + " · " +
      (p.requireReview ? "须审核" : "自由提交")));
    const base = node("textarea");
    base.rows = 4;
    base.value = p.standard;
    base.placeholder = "所有仓库共同遵循的开发步骤与验收标准";
    base.setAttribute("aria-label", "项目基线");
    const repos = node("div");
    function addRepo(name = "", standard = "") {
      const row = node("div", undefined, "repo-rule");
      const alias = node("input");
      alias.value = name;
      alias.placeholder = "仓库别名";
      alias.setAttribute("aria-label", "仓库别名");
      const extra = node("textarea");
      extra.placeholder = "补充规范（可选）";
      extra.setAttribute("aria-label", extra.placeholder);
      extra.value = standard;
      row.append(alias, extra, button("移除", () => { row.remove(); edited(); }, "quiet danger"));
      repos.append(row);
    }
    for (const name of p.repositories) addRepo(name, p.overrides.find(x => x.repo === name)?.standard);
    const scope = check("领取任务必须声明文件范围（至少登记一个仓库）", p.requireScope);
    const review = check("发布规范和完成任务前须由管理员审核", p.requireReview);
    panel.append(node("p", "项目基线对所有仓库生效。补充规范只能增加要求。变更策略将使旧的任务验收失效。"),
      base, repos, button("添加仓库", () => { addRepo(); edited(); }, "secondary"), scope, review,
      button("保存项目规范", () => {
        const entries = Array.from(repos.children, row => ({ repo: row.querySelector("input").value.trim(),
          standard: row.querySelector("textarea").value.trim() }));
        const names = entries.map(x => x.repo);
        if (names.some(name => !/^[a-z0-9_-]{1,64}$/.test(name)) || new Set(names).size !== names.length ||
          (scope.firstChild.checked && !names.length)) {
          $("message").textContent = "请填写唯一仓库别名，只使用小写字母、数字、下划线和短横线。强制声明时需至少一个仓库。";
          return;
        }
        libraryAction({ action: "policy", expectedRevision: p.revision, standard: base.value.trim(),
          repositories: names, overrides: entries.filter(x => x.standard), requireScope: scope.firstChild.checked,
          requireReview: review.firstChild.checked }, "已保存规范，成员接续任务时可读取。");
      }, "primary"));
    // Reuse the draft and its original expectedRevision during reviews and pagination.
    if (policyDraft) content.append(node("p", "已保留未保存的规范草稿。保存时将核对原版本。"),
      button("放弃草稿并刷新", () => {
        if (window.confirm("放弃未保存的规范草稿？")) { policyDraft = undefined; load(page); }
      }));
    content.append(policyDraft ?? panel, node("h2", "待审核的规范"));
    if (!library.proposals.length) empty("暂无待审提案。编辑可用 team_propose 提交规范。");
    for (const proposal of library.proposals) {
      const { draft, prior, key, revision } = proposal;
      const row = node("div", undefined, "leaf");
      const stale = (prior?.revision ?? 0) !== draft.expectedRevision;
      const review = approve => libraryAction({ action: "review", key, policyRevision: p.revision, expectedRevision: revision, approve },
        approve ? "已发布规范。" : "已驳回提案。");
      const ok = button("批准发布", () => review(true), "secondary");
      ok.disabled = stale;
      row.append(node("small", proposal.author + " · " + date(proposal.createdAt)), node("h3", draft.key),
        node("p", "原文  " + (prior?.content ?? "尚未发布"), "muted"), node("p", "提案  " + draft.content));
      if (stale) row.append(node("p", "原文已更新，请驳回后重新提交。", "blocked"));
      row.append(ok, button("驳回", () => review(false), "quiet danger"));
      content.append(row);
    }
    const n = page.proposalOffset || 0;
    pager("drafts", n / 10, library.nextProposalOffset, forward => load({ ...page, proposalOffset: n + (forward ? 10 : -10) }));
    content.append(node("h2", "任务验收"), node("p", "请核对测试记录再放行。提交进度、续租、重新领取或规范变更后需再次验收。", "muted"));
    if (!library.tasks.length) empty("该项目暂无任务。");
    for (const task of library.tasks) {
      const row = node("div", undefined, "leaf");
      row.append(node("small", status[task.state] + " · " + (task.owner || task.to || task.author) + " · " + task.key),
        node("h3", task.title), node("p", task.progress || "尚未提交进度"));
      if (task.blockedBy.length) row.append(node("p", "等待 " + task.blockedBy.join("、"), "blocked"));
      if (task.gate) {
        row.append(node("p", task.scope?.join("、") || "未声明范围", "muted"),
          node("small", "租约到期 " + date(task.expiresAt)));
        appendGate(row, task, p.revision, library.specStamp);
      }
      content.append(row);
    }
    pager("checks", page.offset / 20, library.nextTaskOffset, forward =>
      load({ ...page, offset: page.offset + (forward ? 20 : -20) }));
  }

  function appendGate(row, task, policyRevision, specStamp) {
    const g = task.gate;
    const current = !g.stale && g.taskRevision === task.revision && g.policyRevision === policyRevision;
    if (g.revision) row.append(node("p", (current ? g.approve ? "已通过" : "已退回" : "验收已过期") + " · " + g.evidence));
    const evidence = node("input");
    evidence.maxLength = 1024;
    evidence.autocomplete = "off";
    evidence.placeholder = "核验依据或退回原因，勿填凭据";
    evidence.setAttribute("aria-label", task.title + " 的核验依据");
    const decide = approve => {
      if (!evidence.value.trim()) return evidence.focus();
      libraryAction({ action: "gate", key: task.key, expectedRevision: g.revision, approve,
        taskRevision: task.revision, policyRevision, specStamp, evidence: evidence.value.trim() }, "已记录本次核验。");
    };
    const ok = button("通过验收", () => decide(true), "secondary");
    ok.disabled = !task.progressRevision || !task.scopeAllowed;
    if (task.progress && !task.progressRevision) row.append(node("p", "以上为历史进度，请当前负责人提交新的进度。", "blocked"));
    if (!task.scopeAllowed) row.append(node("p", "范围不符合当前规范，请释放后重新领取。", "blocked"));
    row.append(evidence, ok, button("退回", () => decide(false), "quiet danger"));
  }

  // 日期按本地日历取边界，结束日期含当天。夏令时切换时一天不一定是 24 小时。
  function dayBoundary(value, following = false) {
    if (!value) return;
    const day = new Date(value + "T00:00");
    if (following) {
      const [year, month, date] = value.split("-").map(Number);
      day.setFullYear(year, month - 1, date + 1);
      day.setHours(0, 0, 0, 0);
    }
    return day.toISOString();
  }

  function renderReport() {
    $("content").append($("project-report").content.cloneNode(true));
    const from = $("report-from"), through = $("report-through");
    from.value = page.from || "";
    through.value = page.through || "";
    from.oninput = () => through.min = from.value;
    from.oninput();
    from.form.onsubmit = event => {
      event.preventDefault();
      load({ ...page, from: from.value, through: through.value, history: [] });
    };
    $("report-clear").onclick = () => load({ ...page, from: "", through: "", history: [] });
    if (page.from || page.through) {
      $("report-period").textContent = page.from && page.through ? page.from + " 至 " + page.through
        : page.from ? page.from + " 起" : "截至 " + page.through;
    }
    const legend = node("div", undefined, "legend");
    for (const key of Object.keys(status)) legend.append(node("span", status[key] + " " + report.tasks[key], key));
    $("report-tasks").append(legend, progress(report.tasks));
    function appendRow(name, active, waiting, flow) {
      const row = node("tr");
      const label = node("th", name);
      label.scope = "row";
      row.append(label);
      for (const value of [active, waiting, flow.claims, flow.handoffs, flow.completions]) row.append(node("td", value));
      $("report-members").append(row);
    }
    appendRow("项目合计", report.tasks.active, report.tasks.handoff, report.flow);
    for (const item of report.members) appendRow(item.member, item.active, item.pendingHandoffs, item);
  }

  function renderAudit() {
    const content = $("content");
    if (report) renderReport();
    const heading = node("h2", "审计记录");
    heading.id = "audit-title";
    content.append(heading);
    const audit = report?.audit || data.audit;
    const form = node("form", undefined, "audit-form");
    const actor = node("input");
    actor.id = "actor";
    actor.setAttribute("aria-label", "操作人");
    actor.placeholder = "成员 ID、@host 或 @admin";
    actor.autocomplete = "off";
    actor.autocapitalize = "none";
    actor.maxLength = 64;
    actor.value = page.actor;
    form.append(actor);
    const action = node("select");
    if (report) {
      action.setAttribute("aria-label", "操作类型");
      action.append(new Option("全部操作", ""));
      for (const key of report.actions) action.append(new Option(actions[key] || key, key));
      action.value = page.action || "";
      form.append(action);
    }
    const filter = node("button", "筛选", "primary");
    filter.id = "filter";
    form.addEventListener("submit", event => {
      event.preventDefault();
      load({ ...page, actor: actor.value.trim(), action: action.value, history: [] });
    });
    form.append(filter, button("清除", () => load({ ...page, actor: "", action: "", history: [] })));
    content.append(form, node("p", "按操作人精确匹配。@host 表示主机，@admin 表示共用管理员凭据。仅记录开启审计后的成功操作。" +
      (report ? "此处筛选不影响统计。" : "选择项目后可按日期、操作类型筛选并查看协作统计。"), "muted"));
    if (!audit.items.length) empty("没有匹配的记录。请尝试清除筛选或调整查询范围。");
    for (const item of audit.items) {
      const row = node("article", undefined, "audit-row");
      const context = ["#" + item.id, item.project, item.target, roles[item.role], item.revision && "v" + item.revision].filter(Boolean);
      const detail = node("div");
      detail.append(node("h3", actions[item.action] || item.action));
      if (context.length) detail.append(node("small", context.join(" · ")));
      row.append(node("time", date(item.createdAt)), node("span", item.actor), detail);
      content.append(row);
    }
    pager("audit", page.history.length, audit.nextBefore, forward => {
      const history = forward ? [...page.history, audit.nextBefore] : page.history.slice(0, -1);
      load({ ...page, history });
    });
  }

  function integrationError(code, action) {
    switch (code) {
      case "locked": return "密钥库已锁定。请在服务主机检查主密钥，重启后刷新。";
      case "conflict": return "记录已变更。请取消并刷新后核对。";
      case "unavailable": return "暂时无法连接。请检查允许的地址、TLS、账号权限与密码。MySQL 建议使用主机名和完整 TLS 验证。";
      case "forbidden":
      case "invalid":
        if (action === "authorize") return "无法授权敏感列或已失效的列。请重新测试，只选择允许预览的列。";
        if (action === "catalog") return "无法读取目录。请检查地址白名单和只读账号权限。";
        return "请检查名称、凭据和连接配置，确认符合服务端限制。";
      default: return "服务未能完成请求。请刷新核对状态，再检查服务配置。";
    }
  }

  function renderSettings() {
    const content = $("content");
    const { backend, vault, allowedHosts, items } = integrations;
    if (page.tab === "storage") {
      const backendName = backend === "sqlite" ? "SQLite" : engines[backend];
      const current = node("div", undefined, "storage-backend");
      current.append(node("span", "当前团队数据库"), node("strong", backendName));
      content.append(current, node("p", "团队数据库保存项目、成员、任务和审计记录。要预览项目的外部数据，请单独接入业务库。"),
        button("管理业务库", () => $("sources").click(), "secondary"),
        node("h2", "部署 MySQL 或 PostgreSQL"));
      const steps = node("ol", undefined, "deploy");
      const file = node("li", "准备专用数据库，将连接串写入仅服务账号可读的文件。将 ");
      file.append(node("code", "TWIG_TEAM_DATABASE_URL_FILE"), " 设为文件路径。");
      const init = node("li", "首次启用时，先运行 ");
      init.append(node("code", "twig team db init"), " 初始化表结构，再用相同的配置启动团队服务。");
      steps.append(node("li", "切换已有服务前请停服并备份。初始化不会迁移原有团队数据。"),
        file, init, node("li", "刷新本页，核对当前数据库类型。"));
      content.append(steps, node("p", "备份与恢复仅可在服务主机执行。请勿在管理页上传备份文件或主密钥。", "settings-intro"));
      return;
    }

    const source = page.tab === "sources";
    const kind = source ? "source" : "secret";
    const locked = vault !== "ready";
    const noHosts = source && !allowedHosts.length;
    const add = $("add-integration");
    add.textContent = source ? "接入业务库" : "录入密钥";
    add.disabled = locked || noHosts || (source && !data.projects.length);
    add.onclick = () => edit(kind + ".create");
    const info = node("details", undefined, "vault");
    info.open = locked || noHosts;
    const status = locked ? "已锁定" : "已就绪";
    const hosts = source ? " · 允许 " + allowedHosts.length + " 个地址" : "";
    const key = node("p", "在服务主机将 ");
    key.append(node("code", "TWIG_TEAM_MASTER_KEY_FILE"), " 指向主密钥文件，或通过 ",
      node("code", "TWIG_TEAM_MASTER_KEY"), " 注入主密钥。使用 32 字节随机值的无填充 base64url 编码。请妥善备份，勿直接替换。");
    const generate = node("p", "首次部署可在源码目录运行 ");
    generate.append(node("code", "npm run team:keygen -- /path/outside/repo/master.key"), " 生成文件，路径请换为仓库外的安全位置。");
    info.append(node("summary", "密钥库配置 · " + status + hosts, locked || noHosts ? "danger" : ""), key, generate);
    if (source) {
      const allow = node("p", "将允许访问的主机和端口写入 ");
      allow.append(node("code", "TWIG_TEAM_SOURCE_ALLOW"), "，用英文逗号分隔，如 ", node("code", "db.internal:5432,mysql.internal:3306"), "。");
      info.append(allow);
    }
    info.append(node("p", "配置完成后重启团队服务，刷新本页。"));
    content.append(node("p", source
      ? "仅使用只读账号。新连接默认不开放数据，测试连接后可为指定项目选择预览列，每次最多 20 行。"
      : "Secret Key 和 Token 由服务端加密保存。此处只显示掩码，Agent 无法获取明文。", "settings-intro"), info);
    const records = items.filter(item => item.kind === kind);
    if (source && !data.projects.length) empty("请先新建项目，再接入业务库。", button("新建项目", () => edit("project.add")));
    else if (!records.length) empty(source ? "尚未接入业务库。" : "尚未录入平台密钥。");
    for (const item of records) renderIntegration(item, locked);
  }

  function renderIntegration(item, locked) {
    const source = item.kind === "source";
    const active = item.status === "active";
    const row = node("article", undefined, "integration-row");
    const details = node("div");
    const title = node("h3", item.name);
    title.append(node("span", active ? "已保存" : "已撤销", active ? "enabled" : "muted"));
    const context = source ? item.project + " · " + engines[item.engine] + " · " + item.host + ":" + item.port
      : item.platform + " · " + secretTypes[item.type];
    details.append(title, node("p", context));
    if (source) {
      const schema = item.engine === "mysql" ? "" : " / " + item.schema;
      const tls = item.tls === "disable" ? "未启用 TLS" : "TLS 完整验证";
      details.append(node("p", item.database + schema + " · " + item.user + " · " + tls, "muted"));
    }
    // 掩码固定，永远不展示响应中的凭据内容或长度。
    details.append(node("p", "••••••••　v" + item.revision + " · 更新于 " + date(item.updatedAt), "muted"),
      node("code", "ID " + item.id, "muted"));
    if (active && source) {
      if (!item.tables.length) details.append(node("p", "未授权任何列", "muted"));
      else {
        const access = node("details");
        access.append(node("summary", "已授权 " + item.tables.length + " 张表"));
        for (const entry of item.tables) access.append(node("p", entry.table + "（" + entry.columns.join("、") + "）"));
        details.append(access);
      }
    }
    row.append(details);
    if (active) {
      const controls = node("div", undefined, "integration-buttons");
      function control(label, action, style = "quiet") {
        const btn = button(label, () => edit(action, item), style);
        btn.setAttribute("aria-label", label + " " + item.name);
        btn.disabled = locked && action !== "revoke";
        controls.append(btn);
      }
      if (source) {
        control("测试连接与授权", "catalog", "secondary");
        if (item.tables.length) control("清空授权", "authorize");
      }
      control("轮换", "rotate");
      control("撤销", "revoke", "quiet danger");
      row.append(controls);
    }
    $("content").append(row);
  }

  function field(label, name, value = "", options) {
    const wrap = node("label", label);
    const control = node(options ? "select" : "input");
    control.name = name;
    control.required = true;
    if (options) {
      for (const [id, text] of options) control.append(new Option(text, id));
    } else if (name === "value") {
      control.type = "password";
      control.autocomplete = "new-password";
      control.spellcheck = false;
      control.addEventListener("input", () => {
        control.setCustomValidity(control.value.length > 4096 ? "凭据不能超过 4096 个字符。"
          : control.value.trim() ? "" : "凭据不能全为空格。");
      });
    } else if (integrations && pending.action !== "project.add") {
      control.autocapitalize = "none";
      control.spellcheck = false;
      control.maxLength = ["name", "platform"].includes(name) ? 64 : 63;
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

  function editSource() {
    $("editor").className = "source-form";
    const project = field("所属项目", "project", "", [["", "选择项目"],
      ...data.projects.map(p => [p.project, p.name + " · " + p.project])]);
    if (data.projects.length === 1) project.value = data.projects[0].project;
    const engine = field("数据库类型", "engine", "postgresql", Object.entries(engines));
    const address = field("允许的地址", "address", "", [["", "选择主机和端口"], ...integrations.allowedHosts.map(host => [host, host])]);
    field("数据库名", "database");
    const schema = field("模式（Schema）", "schema", "public");
    field("只读账号", "user");
    const tls = field("连接安全", "tls", "verify-full", [["verify-full", "TLS 完整验证"], ["disable", "关闭 TLS（仅限可信隔离网络）"]]);
    function validate() {
      const mysql = engine.value === "mysql";
      schema.parentElement.hidden = schema.disabled = mysql;
      const ip = /^\d+\.\d+\.\d+\.\d+:/.test(address.value);
      tls.setCustomValidity(mysql && ip && tls.value === "verify-full"
        ? "MySQL 的 TLS 完整验证需要使用主机名。仅在可信隔离网络中可关闭 TLS。" : "");
    }
    for (const control of [engine, address, tls]) control.onchange = validate;
    field("账号密码", "value");
  }

  function editIntegration(action, item) {
    if (item.id) {
      pending.id = item.id;
      pending.expectedRevision = item.revision;
    }
    const kind = item.kind || action.split(".")[0];
    const source = kind === "source";
    const title = actions[action] || actions[kind + "." + action];
    $("editor-title").textContent = title;
    $("submit").textContent = title;
    switch (action) {
      case "secret.create":
        field("名称", "name");
        field("平台", "platform");
        field("凭据类型", "type", "secret_key", Object.entries(secretTypes));
        field("密钥或令牌", "value");
        return "只在最后一栏填写凭据。名称和平台会以明文显示。";
      case "source.create":
        field("连接名称", "name");
        editSource();
        return "请使用专用只读账号。建议使用主机名和完整 TLS 验证。保存后需测试连接并选择列，项目才能预览数据。";
      case "rotate":
        field(source ? "新密码" : "新密钥或令牌", "value");
        return "替换「" + item.name + "」在 twig 保存的凭据。请在" +
          (source ? "原数据库" : "原平台") + "生成新凭据，并确保旧凭据失效。";
      case "revoke":
        $("submit").textContent = "确认撤销";
        return "撤销「" + item.name + "」后，twig 保存的凭据无法恢复。请同时在" +
          (source ? "原数据库" : "原平台") + "使旧凭据失效。";
      case "authorize":
        pending.tables = [];
        $("submit").textContent = "清空授权";
        return "移除「" + item.name + "」的全部列授权？项目 " + item.project + " 将无法预览该业务库。连接和密码会保留。";
      case "catalog":
        $("editor").className = "source-form";
        $("editor-title").textContent = "测试连接与授权";
        $("submit").hidden = true;
        loadCatalog(item);
        return "正在测试「" + item.name + "」并读取表和列…";
    }
  }

  async function loadCatalog(item) {
    try {
      const result = await post("integrations", pending);
      if (!result) return;
      pending.action = "authorize";
      const granted = new Map(item.tables.map(entry => [entry.table, new Set(entry.columns)]));
      const count = node("p");
      count.setAttribute("role", "status");
      const fields = $("fields");
      const list = node("div", undefined, "catalog");
      const choices = [];
      for (const { table, columns } of result.tables) {
        if (!columns.length) continue;
        const group = node("fieldset");
        group.append(node("legend", table));
        for (const column of columns) {
          const label = node("label");
          const input = node("input");
          input.type = "checkbox";
          input.checked = granted.get(table)?.has(column) || false;
          choices.push({ table, column, input });
          label.append(input, column);
          group.append(label);
        }
        list.append(group);
      }
      function update() {
        const tables = new Map();
        for (const { table, column, input } of choices) {
          if (!input.checked) continue;
          if (!tables.has(table)) tables.set(table, []);
          tables.get(table).push(column);
        }
        const selected = [...tables].map(([table, columns]) => ({ table, columns }));
        const total = selected.reduce((n, entry) => n + entry.columns.length, 0);
        const over = selected.length > 20 || selected.some(entry => entry.columns.length > 20);
        count.textContent = "已选 " + selected.length + " 张表，" + total + " 列" + (over ? "，超过上限" : "");
        count.className = over ? "error" : "muted";
        pending.tables = selected;
        $("submit").disabled = over;
        $("submit").textContent = total ? "保存只读授权" : "清空授权";
        $("submit").className = total ? "primary" : "destructive";
        $("submit").hidden = !total && !item.tables.length;
      }
      list.addEventListener("change", update);
      $("instructions").textContent = "「" + item.name + "」连接成功。项目 " + item.project + " 仅可预览所选列。最多 20 张表，每表 20 列。敏感列不可授权。";
      if (choices.length) {
        const toolbar = node("div", undefined, "section-title");
        if (choices.length > 20) {
          const filter = node("input");
          filter.type = "search";
          filter.placeholder = "筛选表名或列名";
          filter.setAttribute("aria-label", filter.placeholder);
          filter.onkeydown = event => {
            if (event.key === "Enter") event.preventDefault();
          };
          filter.oninput = () => {
            const value = filter.value.trim().toLowerCase();
            for (const { table, column, input } of choices) {
              input.parentElement.hidden = !table.toLowerCase().includes(value) && !column.toLowerCase().includes(value);
            }
            for (const group of list.children) group.hidden = !group.querySelector("label:not([hidden])");
          };
          fields.append(filter);
        }
        toolbar.append(count, button("清空全部", () => {
          for (const choice of choices) choice.input.checked = false;
          update();
        }));
        fields.append(toolbar, list);
      } else fields.append(node("p", "没有可授权的基础表或列，请检查账号权限。", "muted"));
      update();
    } catch (error) {
      $("instructions").textContent = "无法加载「" + item.name + "」的表和列。";
      $("action-error").textContent = error.message;
    }
  }

  function integrationInput(input) {
    if (input.action === "source.create") {
      const [host, port] = input.address.split(":");
      delete input.address;
      input.host = host;
      input.port = Number(port);
      if (input.engine === "mysql") input.schema = input.database;
    }
    for (const key of ["name", "platform", "database", "schema", "user"]) {
      if (key in input) input[key] = input[key].trim();
    }
    return input;
  }

  async function loadPermissions({ project, member, role }) {
    $("submit").hidden = true;
    $("editor-title").textContent = member + " 的操作权限";
    const form = pending;
    try {
      const result = await post("permissions", { project, member });
      if (!result || pending !== form) return;
      if (result.project !== project || result.member !== member || result.role !== role ||
        !Number.isSafeInteger(result.grantVersion) || result.grantVersion < 0) {
        throw new Error("项目授权已变动，请关闭并刷新后重新核对。");
      }
      Object.assign(form, { project, member, expectedRole: role, expectedRevision: result.revision,
        expectedGrant: result.grantVersion });
      $("instructions").textContent = project + " · " + roles[role] + " · v" + result.revision +
        "。取消勾选即可收回权限。";
      const group = node("fieldset", undefined, "capabilities");
      group.append(node("legend", "角色允许的操作"));
      // 降级后保留写入限制。任务权限会间接阻止建计划，不能把它误记成用户单独收回了计划权限。
      const choices = [];
      for (const [key, text] of Object.entries(capabilities)) {
        if (role === "reader" && key !== "sources") continue;
        const label = check(text, !result.denied.includes(key));
        const box = label.firstElementChild;
        box.value = key;
        choices.push(box);
        group.append(label);
      }
      const retained = result.denied.filter(key => !choices.some(box => box.value === key));
      if (role === "reader") group.append(node("small", "只读角色无法开启写入权限。" +
        (retained.length ? "仍保留原限制：" + retained.map(key => capabilities[key]).join("、") + "。" : "")));
      const dependency = node("small");
      group.append(dependency);
      const warning = node("p");
      warning.setAttribute("role", "status");
      const reset = button("恢复角色默认权限", () => {
        for (const box of choices) box.checked = true;
        update(true);
        $("submit").focus();
      }, "quiet", "reset-permissions");
      function update(resetting = false) {
        if (resetting) delete form.denied;
        else form.denied = retained.concat(choices.filter(box => !box.checked).map(box => box.value));
        dependency.textContent = role === "editor" && form.denied?.includes("tasks") && !form.denied.includes("plans")
          ? "批量创建计划暂不可用。重新允许写入任务后将自动恢复，如需继续限制请取消勾选。" : "";
        const releasing = result.effective.includes("tasks") && form.denied?.includes("tasks");
        warning.textContent = resetting ? "确认后会清除该成员在本项目的全部限制，包括之前角色的限制。"
          : releasing ? "收回任务权限会立即释放该成员在本项目持有的任务。" : "";
        warning.className = releasing ? "danger" : "muted";
        reset.disabled = resetting;
        $("submit").disabled = !resetting && choices.every(box => !box.checked === result.denied.includes(box.value));
        $("submit").className = releasing ? "destructive" : "primary";
        $("submit").textContent = resetting ? "确认恢复" : releasing ? "收回并释放任务" : "保存权限";
      }
      group.onchange = () => update();
      if (result.denied.length) group.append(reset);
      $("fields").append(group, warning);
      update();
      $("submit").hidden = false;
    } catch (error) {
      if (pending !== form) return;
      $("instructions").textContent = "无法读取 " + project + " 的操作权限。";
      $("action-error").textContent = error.message;
    }
  }

  function edit(action, item = {}) {
    if (request) return;
    const danger = ["reject", "retire"].includes(item.decision) ||
      ["ungrant", "member.revoke", "invite.revoke", "revoke", "authorize", "delivery.revoke"].includes(action);
    $("editor").className = "";
    $("submit").hidden = $("submit").disabled = false;
    pending = { action };
    $("editor-title").textContent = actions[action];
    $("action-error").textContent = "";
    $("fields").replaceChildren();
    $("submit").className = danger ? "destructive" : "primary";
    $("submit").textContent = danger ? "确认" + actions[action] : actions[action];
    let hint;
    switch (action) {
      case "delivery.confirm":
      case "delivery.revoke": {
        pending = { action, project: item.project, key: item.key, expectedRevision: item.revision, snapshot: item.snapshot };
        hint = item.title + "（" + item.key + "）。说明会写入管理员可见的交付记录，请勿填写凭据。";
        const label = node("label", action === "delivery.confirm" ? "交付依据" : "撤销原因");
        const note = node("textarea");
        note.required = true;
        note.maxLength = 1024;
        note.name = "note";
        note.rows = 4;
        label.append(note);
        $("fields").append(label);
        break;
      }
      case "permissions":
        hint = "正在读取项目权限…";
        loadPermissions(item);
        break;
      case "policy":
      case "review":
        hint = editMemory(action, item);
        break;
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
            pending.expectedGrant = current?.grantVersion ?? null;
            pending.expectedRole = current?.role ?? null;
            role.value = current?.role || "reader";
            $("instructions").textContent = current
              ? "当前角色为" + roles[current.role] + "。更改角色会保留单独收回的操作权限。"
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
        pending = { action, project: item.project, member: item.member,
          expectedGrant: item.grantVersion, expectedRole: item.role };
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
      default:
        hint = editIntegration(action, item);
    }
    if (hint) $("instructions").textContent = hint;
    $("editor").showModal();
  }

  $("action-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (request || !pending || $("submit").hidden || $("submit").disabled) return;
    const input = { ...pending, ...Object.fromEntries(new FormData(event.target)) };
    const enabled = Array.from(event.target.elements).filter(field => !field.disabled);
    for (const field of enabled) field.disabled = true;
    if ("ttlMinutes" in input) input.ttlMinutes = Number(input.ttlMinutes);
    $("submit").disabled = $("cancel").disabled = true;
    $("action-error").textContent = "";
    try {
      if (input.action === "delivery.confirm" || input.action === "delivery.revoke") {
        input.note = input.note.trim();
        if (!input.note) {
          $("action-error").textContent = "请填写交付依据或撤销原因。";
          return;
        }
        const label = actions[input.action];
        input.action = input.action === "delivery.confirm" ? "confirm" : "revoke";
        const result = await post("delivery", input);
        if (!result) return;
        if (result.project !== input.project || result.key !== input.key) throw new Error("返回的交付记录不匹配，请取消并刷新。");
        closeEditor();
        await load(page, label + "成功。");
        return;
      }
      if (input.action === "permissions") {
        $("fields").querySelector("fieldset").disabled = true;
        input.action = input.denied ? "update" : "reset";
        const result = await post("permissions", input);
        if (!result) return;
        closeEditor();
        await load(page, input.member + " 在 " + input.project + " 的操作权限已" +
          (input.action === "reset" ? "恢复为角色默认值。" : "更新。"));
        return;
      }
      if (input.action === "policy" || input.action === "review") {
        if (input.action === "policy") {
          input.enabled = input.enabled === "on";
          input.ttlDays = Number(input.ttlDays);
        } else input.reason = input.reason.trim();
        const result = await post("governance", input);
        if (!result) return;
        closeEditor();
        await load({ ...page, context: undefined, memoryOffset: 0 }, $("submit").textContent + "成功。");
        return;
      }
      const integration = integrations && input.action !== "project.add";
      const operation = integration ? post("integrations", integrationInput(input)) : post("action", input);
      if ("value" in input) {
        event.target.elements.namedItem("value").value = "";
        delete input.value;
      }
      const result = await operation;
      if (!result) return;
      closeEditor();
      if (integration) {
        const notice = input.action === "source.create" ? "连接已保存。请测试连接并选择可预览的列。"
          : input.action === "authorize" ? (input.tables.length ? "已保存只读授权。" : "已清空授权。")
          : $("editor-title").textContent + "成功。";
        await load(page, notice);
        return;
      }
      if (result.invite) showInvite(result.invite);
      const next = input.action === "project.add" ? { ...firstPage, project: input.project }
        : { ...firstPage, project: page.project ? (input.project ?? page.project) : "", tab: "members" };
      await load(next, actions[input.action] + "成功。");
    } catch (error) {
      if (pending?.action === "permissions" || pending?.action.startsWith("delivery.")) $("submit").hidden = true;
      $("action-error").textContent = error.message;
    } finally {
      for (const field of enabled) field.disabled = false;
      $("submit").disabled = $("cancel").disabled = false;
    }
  });
  function closeEditor() {
    pending = undefined;
    $("action-form").reset();
    $("fields").replaceChildren();
    $("instructions").replaceChildren();
    $("editor").close();
  }

  function cancelEditor() {
    if (request && (pending?.action === "catalog" || (pending?.action === "permissions" && $("submit").hidden))) {
      request.abort();
      request = undefined;
    }
    if (!request) closeEditor();
  }
  $("editor").addEventListener("cancel", event => {
    event.preventDefault();
    cancelEditor();
  });
  $("cancel").onclick = cancelEditor;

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
  $("refresh").onclick = () => load({ ...page, history: [], offset: 0, context: undefined, memoryOffset: 0 }, "", true);
  $("new-project").onclick = () => edit("project.add");
  $("invite").onclick = () => edit("invite.create");
  $("project-select").onchange = event => load({ ...firstPage, project: event.target.value });
  for (const tab of $("settings").children) {
    tab.onclick = () => load({ ...firstPage, tab: tab.id });
  }
  for (const tab of $("tabs").children) {
    tab.onclick = () => load({ ...firstPage, project: page.project, tab: tab.id });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hideLink();
  });
  window.addEventListener("pagehide", () => signOut());
})();
