import { fetchOverview, inspect, operate, runHandoff, runSync, startFeature } from "./api.js";
import { loadHistory, runUpgradeSpecAction } from "./board.js";
import { bindFilesView, leaveFilesView, initFilesView, saveFile, selectedFileProject } from "./files.js";
import { dependencyDetails, featureAction, featureList, featureRow } from "./featureList.js";
import { initTheme } from "./theme.js";
import { cssId, esc, formatAge, icon, STATUS_ORDER, TASK_TYPES, statusCell } from "./ui.js";

const $ = id => document.getElementById(id);
const main = $("main"), dialog = $("dialog"), notice = $("notice");
const button = (action, label, primary = false) =>
  `<button type="button" class="btn${primary ? " primary" : ""}" data-action="${action}">${label}</button>`;
const options = (list, current) => list.map(x =>
  `<option value="${esc(x)}"${x === current ? " selected" : ""}>${esc(x)}</option>`).join("");
const lines = list => list.map(esc).join("<br>");
let projects = [], project, feature, request = 0, saving = false;
// 概览返回前，已选项目可能与上一次渲染的 project 不同。
let boardName, currentView, expanded = false;
let query = "", filter = "all";
const guide = `<h2>接入本地项目</h2><p>在目标仓库根目录执行 <code>twig init</code>，再刷新看板。
档案默认随项目保存。需要本机集中管理时，首次接入使用 <code>twig init --archive-location twig</code>。</p>
<p>Agent 和桌面须使用同一用户与 TWIG_HOME。执行 <code>twig doctor</code> 核对登记和路径。</p>`;

async function load(name = boardName, key = name === project?.name ? feature?.key : undefined, message = "") {
  boardName = name;
  const token = ++request;
  // 从档案视图切换到另一项目时，不能在请求期间显示旧项目详情。
  if (name !== project?.name) main.textContent = "正在切换项目…";
  main.inert = true;
  main.setAttribute("aria-busy", "true");
  notice.textContent = "正在读取本地项目…";
  try {
    const data = await fetchOverview();
    if (token !== request) return;
    projects = data.projects;
    $("updated").textContent = "更新于 " + new Date(data.generatedAt).toLocaleTimeString("zh-CN");
    const selected = projects.find(p => p.name === name);
    choose(selected ?? projects[0], selected ? key : undefined, !!message);
    notice.textContent = message;
  } catch (error) {
    if (token !== request) return;
    main.textContent = "读取失败，确认数据库状态后刷新。";
    notice.textContent = message ? message + "。概览刷新失败，请勿重复提交。" + error.message : error.message;
  } finally {
    if (token === request) {
      main.inert = false;
      main.removeAttribute("aria-busy");
    }
  }
}

function choose(p, key, afterWrite = false) {
  if (p?.name !== project?.name) {
    query = "";
    filter = "all";
    expanded = false;
  }
  boardName = p?.name;
  project = p;
  feature = undefined;
  notice.textContent = "";
  if (!p) {
    main.innerHTML = `<section class="empty">${guide}</section>`;
    return;
  }
  const id = cssId(p.name);
  const picker = `<div class="toolbar"><label>项目 <select id="picker">${options(projects.map(x => x.name), p.name)}</select></label>
    <span class="location">${esc(p.rootPath)}</span>${button("doctor", "只读诊断")}${button("guide", "接入与备份")}</div>`;
  if (p.error) {
    main.innerHTML = picker + `<p role="alert">${esc(p.error)}</p>`;
    return;
  }
  const q = p.quality;
  main.innerHTML = picker + `<section class="project">
    <div class="p-head">
      ${button("start", icon("branch") + "开工登记", true)}${button("check", "运行交接自检")}
      ${button("decisions", "查询决策")}${button("sync", "反向同步基线")}
      <span class="spacer"></span>${button("spec", "规范 " + esc(p.specVersion))}${button("preview", "升级预演")}
    </div>
    ${p.warning ? `<p class="issues" role="alert">${esc(p.warning)}</p>` : ""}
    <div id="issues-${id}" class="issues" role="status" hidden></div>
    <div class="workspace">
      <nav aria-label="功能列表" id="features">
        <div class="feature-tools">
          <div class="row-title">
            <h2>功能 <small id="feature-count" role="status"></small></h2>
            <button type="button" id="feature-reset" hidden>清除筛选</button>
          </div>
          <label class="search">
            <span aria-hidden="true">${icon("search")}</span>
            <input id="feature-search" type="search" aria-label="搜索功能 key、标题、分支或会话" placeholder="功能、标题、分支或会话">
          </label>
          <select id="feature-filter" aria-label="按下一步或风险筛选功能"></select>
        </div>
        <div id="feature-results"></div>
      </nav>
      <article id="detail"></article>
    </div>
    <details class="history"><summary>项目质量 · ${q ? (q.ok ? "通过" : "失败") + " · " + esc(q.evidence.message) : "暂无记录"}　查看质量和自检趋势</summary>
      <div class="chart" id="chart-${id}"></div><div class="chart" id="qchart-${id}"></div>
    </details>
  </section>`;
  loadHistory(p.name);
  renderFeatures(key, afterWrite || expanded, afterWrite);
}

function renderFeatures(key = feature?.key, open = false, reveal = false) {
  const features = project.features;
  let list = featureList(features, query, filter);
  // 跳转到筛选范围之外的依赖、或操作后功能移出当前分类时，显式显示目标。
  if (reveal && !list.rows.some(({ f }) => f.key === key) && features.some(f => f.key === key)) {
    query = "";
    filter = "all";
    list = featureList(features, query, filter);
  }
  $("feature-search").value = query;
  $("feature-filter").innerHTML = list.options;
  $("feature-reset").hidden = !query && filter === "all";
  $("feature-count").textContent = list.rows.length + " / " + features.length;
  $("feature-results").innerHTML = list.rows.map(featureRow).join("") ||
    `<p class="empty">${features.length ? "没有匹配的功能，请清除筛选或更换关键词。" : "暂无功能，点击开工登记。"}</p>`;
  const selected = list.rows.find(({ f }) => f.key === key);
  const next = (selected ?? list.rows[0])?.f;
  if (next && next === feature && expanded === open) markCurrent();
  else detail(next, open && !!selected);
}

function markCurrent() {
  const list = $("feature-results");
  for (const b of list.querySelectorAll("button")) {
    const selected = project.features[b.dataset.index] === feature;
    b.setAttribute("aria-current", String(selected));
    if (selected && list.scrollHeight > list.clientHeight) {
      if (b.offsetTop < list.scrollTop) list.scrollTop = b.offsetTop;
      else if (b.offsetTop + b.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = b.offsetTop + b.offsetHeight - list.clientHeight;
      }
    }
  }
}

function detail(f, open) {
  expanded = open;
  feature = f;
  const pane = $("detail");
  pane.parentElement.classList.toggle("expanded", expanded);
  if (!f) {
    pane.innerHTML = project.features.length ? '<p class="secondary">调整左侧筛选条件后查看功能详情。</p>' : guide;
    return;
  }
  markCurrent();
  const q = project.quality;
  const lock = f.lock;
  const acquire = button("acquire", "获取主锁");
  const unlocked = f.status === "排队中" || f.blockedBy.length ? "" :
    featureAction(f) === "review" ? acquire : `<details><summary>更多操作</summary>${acquire}</details>`;
  pane.innerHTML = `<div class="back">${button("back","返回功能列表")}</div>
    <div class="row-title"><h2 tabindex="-1" id="key">${esc(f.key)} <small>${esc(f.title)}</small></h2>${button("status", "流转状态")}</div>
    <p class="secondary">${statusCell(f.status)}　${icon("branch")} ${esc(f.branch || "未登记分支")}　登记会话 ${esc(f.mainSession || "无")}</p>
    <dl>
      <dt>主处理锁</dt><dd>${lock ? `<strong>${esc(lock.sessionId)}</strong>　持有 ${formatAge(lock.heldMs)}${lock.stale ? " · 已超时" : ""}（阈值 ${project.staleLockHours} 小时）` : "当前无锁"}</dd>
      ${dependencyDetails(f, project.features)}
      <dt>计划范围</dt><dd>${lines(f.paths) || "未声明，交集未知"}</dd>
    </dl>
    ${f.conflicts.length ? `<div class="risk"><strong>范围交叠，请协调后修改</strong>
      ${f.conflicts.map(c => `<p><code>${esc(c.path)}</code> ↔ <code>${esc(c.other)}</code>　${esc(c.key)} / ${esc(c.session)}</p>`).join("")}</div>` : ""}
    ${f.unknown.length ? `<p>对方范围未知 · ${esc(f.unknown.map(u => u.key + " / " + u.session).join("、"))}</p>` : ""}
    <p class="next">${esc(f.next)}</p>
    <div class="actions">${button("resume","只读接续",true)}
      ${lock ? button("scope","声明范围") + button("handoff","填写交接") + button("release","释放锁") : unlocked}</div>
    <h3>验收余项 · ${f.openChecklistItems.length}</h3>
    ${f.openChecklistItems.length ? `<ul>${f.openChecklistItems.map(t => `<li>${esc(t.replace(/^- \[ \] /,""))}</li>`).join("")}</ul>` :
      f.onDisk ? "请对照验收清单核实" : "尚未建档。在目标仓库使用 twig append-session 建立六件套后再交接。"}
    <h3>项目质量</h3><p>${q ? (q.ok ? "通过" : "失败") + " · " + esc(q.at) + " · " + esc(q.evidence.message) : "暂无证据，请先核对配置，再运行 twig run-quality"}</p>
    <h3>最新决策</h3><div id="latest" role="status">读取中…</div>`;
  const latest = $("latest");
  inspect("decisions", project.name, { key:f.key }).then(r => {
    latest.innerHTML = decisionText(r, 1);
  }).catch(e => latest.textContent = e.message);
}

function decisionText(r, limit) {
  return lines(r.warnings) + (r.items.sort((a,b) => b.seq - a.seq).slice(0,limit).map(d =>
    `<section class="decision"><strong>${esc(d.feature)} / ${esc(d.id)}　${esc(d.title)}</strong>
      <pre>${esc(d.body)}</pre><small>${d.path ? esc(d.path) + " · 第 " + d.line + " 行" : "数据库记录 · 缺少原文"}</small></section>`
  ).join("") || "未找到决策");
}

function show(title, html) {
  dialog.innerHTML = `<div class="row-title"><h2 id="dialog-heading">${esc(title)}</h2>${button("close","关闭")}</div>${html}`;
  dialog.showModal();
  dialog.querySelector("input,textarea,select")?.focus();
}

const labels = { acquire:"获取主锁", release:"释放锁", scope:"声明范围", handoff:"填写交接", start:"开工登记",
  status:"流转状态", decisions:"查询决策", resume:"只读接续", preview:"升级预演", doctor:"只读诊断",
  spec:"生效规范", check:"运行交接自检", sync:"反向同步基线", guide:"接入与备份" };

function formFor(action, p, f) {
  const text = (name,label,required=true,value="") =>
    `<label>${label}<textarea name="${name}" maxlength="2000" ${required ? "required" : ""}>${esc(value)}</textarea></label>`;
  const fields = {
    scope: () => text("paths","项目相对路径，每行一项。留空清除声明", false, f.paths.join("\n")) +
      "<p>仅提醒路径交叠，不监视源码或阻止修改。释放锁时清空。</p>",
    handoff: () => text("progress","进展") + text("blockers","阻塞（可选）",false) + text("next","下一步") +
      "<p>自检通过后追加到会话记录。请勿填写密钥。状态和锁保持不变。</p>",
    status: () => `<label>目标状态<select name="status">${options(Object.keys(STATUS_ORDER).filter(x=>x!=="未建档"), f.status)}</select></label>`,
    start: () => `<label>功能 key<input required name="key" maxlength="100"></label>
      <label>任务类型<select name="taskType">${options(TASK_TYPES)}</select></label>
      <label>标题（可选）<input name="title" maxlength="200"></label>
      <label>源分支（新需求默认当前分支）<input name="base" maxlength="200"></label>
      <label>依赖 key（逗号分隔）<input name="dependsOn"></label>
      <p>请先确认源分支。新需求会创建并切换分支，未完成依赖会排队。</p>`,
    release: () => "<p>释放后清除计划范围，其他会话可以取锁。请确认已完成必要交接。</p>",
    acquire: () => "<p>请先通过只读接续核对上次交接、工作区和当前待办。</p>",
    decisions: () => `<label>功能 key（留空查全部）<input name="key" value="${esc(f?.key)}"></label>
      <label>关键词或 D-编号<input name="search" type="search"></label>`,
  };
  const search = action === "decisions";
  show(labels[action] + " · " + p.name + (search || action === "start" ? "" : " / " + f.key),
    `<form id="operation">
      ${search ? "" : '<label>你的会话 ID<input name="session" required maxlength="100" autocomplete="off"></label>'}
      ${fields[action]()}<div id="problem" role="alert"></div>
      <button class="btn primary" type="submit">${search ? "查询" : action === "handoff" ? "自检并交接" : "确认" + labels[action]}</button>
    </form><div id="results" role="status"></div>`);
  const form = $("operation"), problem = $("problem"), results = $("results");
  for (const field of form.elements) field.setAttribute("aria-describedby","problem");
  form.onsubmit = async event => {
    event.preventDefault();
    if (saving) return;
    const data = Object.fromEntries(new FormData(form));
    const submit = form.querySelector("button");
    const invalid = [...form.elements].find(field => field.required && !field.value.trim());
    if (invalid) {
      problem.textContent = "必填项不能只包含空白";
      invalid.setAttribute("aria-invalid","true");
      invalid.focus();
      return;
    }
    for (const field of form.elements) field.removeAttribute("aria-invalid");
    saving = submit.disabled = true;
    problem.textContent = "";
    results.textContent = search ? "查询中…" : "提交中…";
    try {
      if (search) {
        const query = Object.fromEntries(Object.entries(data).filter(([,v])=>v.trim()));
        results.innerHTML = decisionText(await inspect("decisions", p.name, query));
        return;
      }
      let message = labels[action] + "成功";
      if (action === "start") {
        const r = await startFeature(p.name, { ...data, sessionId:data.session,
          dependsOn:data.dependsOn.split(/[,，]/).map(s=>s.trim()).filter(Boolean) });
        message = r.message;
      } else {
        if (action === "scope") data.paths = data.paths.split("\n").filter(s=>s.trim());
        const r = await operate(p.name, { ...data, action, key:f.key, revision:f.revision });
        if (action === "handoff") {
          const issues = r.gate.issues.items.map(i => i.message).join("\n");
          if (!r.ok) throw new Error("自检失败，上次成功基线已保留。\n" + issues);
          message = `自检通过 · 已交接 S-${r.seq}，仍持锁。${r.needsStaging ? "请检查并显式暂存会话记录。" : ""}\n${issues}`;
        }
      }
      dialog.close();
      await load(p.name, data.key || f?.key, message);
      $("key")?.focus({ preventScroll: true });
    } catch (error) {
      results.textContent = "";
      problem.textContent = error.message;
      if (/持有|会话/.test(error.message)) form.elements.session?.setAttribute("aria-invalid","true");
    } finally {
      saving = submit.disabled = false;
    }
  };
}

async function act(action) {
  if (saving) return;
  const p = project, f = feature;
  if (action === "close") return dialog.close();
  if (action === "back") {
    expanded = false;
    $("detail").parentElement.classList.remove("expanded");
    return $("features").querySelector('[aria-current="true"]').focus();
  }
  if (action === "guide") return show("本地操作", guide + `<h2>质量与备份</h2>
    <p>在项目根核对 .twig.json 命令，确认可信后执行 <code>twig run-quality</code>。备份含明文档案，请保存到项目和数据目录之外。</p>
    <pre>twig backup --output /安全目录/新备份.json
twig restore --input /安全目录/新备份.json --root /目标项目 --dry-run</pre>
    <p>只恢复可信的同版包，不覆盖已有文件。预演通过并核对目标后移除 --dry-run。旧包先用原版本恢复，再升级。</p>`);
  if (["start","status","handoff","acquire","release","scope","decisions"].includes(action)) return formFor(action,p,f);
  show(labels[action] + " · " + p.name, '<div id="report" role="status">加载中…</div>');
  const out = $("report");
  try {
    if (action === "check" || action === "sync") {
      saving = true;
      const r = action === "check" ? await runHandoff(p.name) : await runSync(p.name);
      out.textContent = action === "check" ? [r.ok ? "自检通过" : "自检未通过", ...r.issues.map(i=>i.level+" · "+i.message)].join("\n")
        : `扫描 ${r.scanned} 份档案，更新 ${r.changed} 份基线`;
      loadHistory(p.name);
      return;
    }
    const r = await inspect(action,p.name,action === "resume" ? { key:f.key } : {});
    if (action === "preview") {
      out.textContent = [r.status, r.fromVersion + " → " + r.version, r.summary, r.conflictCount && r.conflictCount+" 处冲突"].filter(Boolean).join("\n");
      if (r.wouldUpgrade && r.plan && out.isConnected) {
        const apply = document.createElement("button");
        apply.textContent = "确认按预演升级";
        apply.className = "btn primary";
        apply.onclick = async () => {
          if (saving) return;
          saving = apply.disabled = true;
          const issues = $("issues-"+cssId(p.name));
          issues.hidden = false;
          try {
            await runUpgradeSpecAction(p.name,r.plan);
            dialog.close();
            await load(p.name,f?.key,issues.textContent);
          } finally { saving = false; }
        };
        out.after(apply);
      }
    } else {
      if (action === "resume") {
        const note = r.last?.note;
        const tasks = r.current.open;
        const section = (heading, body) => `<h3>${esc(heading)}</h3><div>${esc(body)}</div>`;
        out.innerHTML = (note ? section("上次交接 · S-" + r.last.seq + " / " + (note.session || "未署名"),
          ["进展　" + note.progress, "阻塞　" + (note.blockers || "未填写") + "（需复核）", "下一步　" + note.next].join("\n")) :
          section("暂无交接基线", "请从当前档案核对进度。")) +
          (r.changes.length ? section("期间变化", r.changes.join("\n")) : "") +
          section("当前待办 · " + r.current.feature.status, tasks ?
            tasks.items.map(i => "#" + i.line + "　" + i.text).join("\n") + (tasks.omitted ? "\n另有 " + tasks.omitted + " 项" : "") || "无未勾项" : "未知") +
          lines(r.warnings) + `<details><summary>查看完整接续报告</summary>${esc(r.text)}</details>`;
      } else out.textContent = r.content ?? r.lines.join("\n");
      if (action === "resume" && out.isConnected) {
        const again = document.createElement("button");
        again.textContent = "刷新接续";
        again.className = "btn";
        again.onclick = () => act("resume");
        out.before(again);
      }
    }
  } catch (error) { out.textContent = error.message; }
  finally { if (action === "check" || action === "sync") saving = false; }
}

function switchView(view) {
  if (currentView === view) return;
  const returning = currentView === "files";
  if (returning && !leaveFilesView()) {
    history.replaceState(null, "", "#files");
    return;
  }
  currentView = view;
  const files = view === "files";
  for (const id of ["board","files"]) {
    $("tab-"+id).classList.toggle("active",id===view);
    $("tab-"+id).setAttribute("aria-pressed", String(id===view));
  }
  main.style.display = files ? "none" : "";
  $("files-view").style.display = files ? "" : "none";
  history.replaceState(null,"","#"+view);
  if (files) {
    ++request;
    main.inert = false;
    main.removeAttribute("aria-busy");
    notice.textContent = "";
    initFilesView(boardName);
  } else load(returning ? selectedFileProject() ?? boardName : boardName);
}
initTheme();
bindFilesView();
dialog.oncancel = e => { if (saving) e.preventDefault(); };
$("editor-save").onclick = saveFile;
$("tab-board").onclick = () => switchView("board");
$("tab-files").onclick = () => switchView("files");
document.querySelector('[data-role="refresh"]').onclick = () => {
  if (currentView === "files") initFilesView();
  else load();
};
main.oninput = e => {
  if (e.target.id === "feature-search") {
    query = e.target.value;
    renderFeatures();
  }
};
main.onchange = e => {
  if (e.target.id === "feature-filter") {
    filter = e.target.value;
    renderFeatures();
  }
  if (e.target.id === "picker") {
    choose(projects.find(p=>p.name===e.target.value));
    $("picker").focus();
  }
};
document.addEventListener("click", e => {
  const b = e.target.closest("button");
  if (b?.id === "feature-reset") {
    query = "";
    filter = "all";
    renderFeatures();
    $("feature-search").focus();
  }
  if (b?.dataset.dependency !== undefined) {
    renderFeatures(b.dataset.dependency, true, true);
    $("key")?.focus();
  }
  if (b?.dataset.index !== undefined) {
    detail(project.features[b.dataset.index], true);
    if (matchMedia("(max-width: 760px)").matches) $("key").focus();
  }
  if (b?.dataset.action) act(b.dataset.action);
});
window.onhashchange = () => { if (!dialog.open) switchView(location.hash === "#files" ? "files" : "board"); };
switchView(location.hash === "#files" ? "files" : "board");
