/** 功能看板视图：项目卡片、功能表、交接自检、趋势图、规范升级、开工登记与状态流转。 */
import { fetchHandoffHistory, fetchQualityHistory, runHandoff, runSync, runUpgradeSpec, startFeature, updateStatus } from "./api.js";
import { STATUS_ORDER, TASK_TYPES, cssId, esc, formatAge, icon, statusCell } from "./ui.js";

const STATUS_OPTIONS = Object.keys(STATUS_ORDER).sort((a, b) => STATUS_ORDER[a] - STATUS_ORDER[b]);

/** 渲染全部项目卡片，返回已登记的项目名列表。 */
export function renderBoard(projects) {
  const main = document.getElementById("main");
  if (!projects.length) {
    main.innerHTML = '<div class="empty">尚未登记任何项目。<br>在目标仓库执行 <code>twig init</code> 后回到此页。</div>';
    return [];
  }
  main.innerHTML = projects.map(projectHtml).join("");
  return projects.map((p) => p.name);
}

function featureRow(f, projectName) {
  const rowClass = f.status === "排队中" ? "queued" : f.status === "阻塞" ? "blocked" : "";
  const branch = f.branch
    ? `<span class="branch">${icon("branch")}${esc(f.branch)}</span>`
    : '<span class="dash">—</span>';
  const lock = f.lock
    ? f.lock.stale
      ? `<span class="lock stale" title="疑似僵尸锁：持有者可能失联，确认后 twig lock release --force 并按规范留痕">⚠${icon("lock")}${esc(f.lock.sessionId)} ${esc(formatAge(f.lock.heldMs))}</span>`
      : `<span class="lock">${icon("lock")}${esc(f.lock.sessionId)}</span>`
    : '<span class="dash">—</span>';
  const deps = f.blockedBy && f.blockedBy.length
    ? f.blockedBy.map((d) => `<span class="dep">等 ${esc(d)}</span>`).join("")
    : '<span class="dash">—</span>';
  const open = f.openChecklistItems ? f.openChecklistItems.length : 0;
  const updated = f.updatedAt ? new Date(f.updatedAt.replace(" ", "T")).toLocaleString("zh-CN") : "—";
  const options = STATUS_OPTIONS.map((s) => `<option value="${esc(s)}"${s === f.status ? " selected" : ""}>${esc(s)}</option>`).join("");
  return `<tr class="${rowClass}">
    <td><span class="fkey">${esc(f.key)}</span>${f.title ? `<br><span class="ftitle">${esc(f.title)}</span>` : ""}</td>
    <td>${statusCell(f.status)}<span class="trans"><select class="status-select" data-current="${esc(f.status)}" aria-label="流转状态">${options}</select><button class="btn mini" data-action="transition" data-project="${esc(projectName)}" data-key="${esc(f.key)}" type="button" disabled>流转</button></span></td>
    <td>${branch}</td>
    <td>${lock}</td>
    <td>${deps}</td>
    <td><span class="num">${open}</span></td>
    <td class="dim-cell">${esc(f.mainSession || "—")}</td>
    <td class="dim-cell">${updated}</td>
  </tr>`;
}

function sessionDefault() {
  const d = new Date();
  const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `S-${ds}-01`;
}

function startFormHtml(p) {
  const id = "startform-" + cssId(p.name);
  const typeOptions = TASK_TYPES.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
  return `<form class="start-form" data-project="${esc(p.name)}" id="${id}" style="display:none">
    <label>功能 key<input name="key" required maxlength="100" placeholder="如 user-export"></label>
    <label>任务类型<select name="taskType">${typeOptions}</select></label>
    <label>标题<input name="title" maxlength="200" placeholder="可空"></label>
    <label>源分支<input name="base" maxlength="200" placeholder="新需求默认当前分支"></label>
    <label>依赖 key<input name="dependsOn" placeholder="逗号分隔，可空"></label>
    <label>Session<input name="sessionId" required maxlength="100" value="${esc(sessionDefault())}"></label>
    <button class="btn primary" type="submit">开工</button>
    <span class="hint">新需求将拉临时分支 &lt;源分支&gt;-&lt;key&gt;；依赖未「已完成」自动排队</span>
  </form>`;
}

function projectHtml(p) {
  const feats = [...p.features].sort(
    (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || a.key.localeCompare(b.key),
  );
  const table = p.features.length
    ? `<div class="table-wrap"><table>
        <thead><tr><th>功能</th><th>状态 / 流转</th><th>分支</th><th>主处理锁</th><th>依赖</th><th>未勾验收</th><th>主 Session</th><th>更新时间</th></tr></thead>
        <tbody>${feats.map((f) => featureRow(f, p.name)).join("")}</tbody>
      </table></div>`
    : '<div class="empty">无功能档案</div>';
  return `<section class="project" id="project-${cssId(p.name)}">
    <div class="p-head">
      <h2>${esc(p.name)}</h2>
      <span class="path">${esc(p.rootPath)}</span>
      <span class="meta">${icon("file")} 规范 ${esc(p.specVersion)}（${p.specVersionCount} 个版本） · ${p.features.length} 个功能</span>
      <span class="spacer"></span>
      <span class="actions">
        <button class="btn" data-action="check" data-project="${esc(p.name)}">${icon("shield")}运行交接自检</button>
        <button class="btn ghost" data-action="sync" data-project="${esc(p.name)}">${icon("sync")}反向同步基线</button>
        <button class="btn ghost" data-action="upgrade-spec" data-project="${esc(p.name)}">${icon("refresh")}升级规范</button>
        <button class="btn ghost" data-action="toggle-start" data-project="${esc(p.name)}">${icon("branch")}开工登记</button>
      </span>
    </div>
    ${startFormHtml(p)}
    <div class="chart" id="chart-${cssId(p.name)}"><div class="title">交接自检趋势<span class="stats">加载中…</span></div></div>
    <div class="chart" id="qchart-${cssId(p.name)}"><div class="title">质量执行趋势<span class="stats">加载中…</span></div></div>
    ${table}
    <div class="issues" id="issues-${cssId(p.name)}" style="display:none"></div>
  </section>`;
}

/** 操作结果展示：与自检/同步共用 issues 区域（成功绿色 / 失败红色）。 */
function showResult(name, text, ok) {
  const el = document.getElementById("issues-" + cssId(name));
  el.style.display = "block";
  el.innerHTML = `<span class="${ok ? "ok" : "err"}">${esc(text)}</span>`;
}

/** 事件委托：项目卡片上的自检/同步/升级/开工/流转（动态生成内容统一走这里） */
export function bindBoardActions() {
  const main = document.getElementById("main");
  main.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const { action, project } = btn.dataset;
    if (action === "check") runCheck(project);
    if (action === "sync") runSyncAction(project);
    if (action === "upgrade-spec") runUpgradeSpecAction(project);
    if (action === "toggle-start") {
      const form = document.getElementById("startform-" + cssId(project));
      if (form) form.style.display = form.style.display === "none" ? "" : "none";
    }
    if (action === "transition") {
      const select = btn.parentElement.querySelector("select.status-select");
      runTransition(project, btn.dataset.key, select.value);
    }
  });
  // 流转下拉值变化后才点亮「流转」按钮，防误触
  main.addEventListener("change", (e) => {
    const select = e.target.closest("select.status-select");
    if (!select) return;
    const btn = select.parentElement.querySelector('button[data-action="transition"]');
    if (btn) btn.disabled = select.value === select.dataset.current;
  });
  main.addEventListener("submit", (e) => {
    const form = e.target.closest("form.start-form");
    if (!form) return;
    e.preventDefault();
    runStart(form);
  });
}

export async function runCheck(name) {
  const el = document.getElementById("issues-" + cssId(name));
  el.style.display = "block";
  el.textContent = "自检中…";
  try {
    const r = await runHandoff(name);
    const lines = r.issues.map((i) => `<span class="${i.level === "error" ? "err" : "wrn"}">[${i.level === "error" ? "FAIL" : "WARN"}] ${esc(i.message)}</span>`);
    lines.push(`<span class="${r.ok ? "ok" : "err"}">---- ${r.ok ? "通过" : "未通过"}：${r.errors} 错误 / ${r.warnings} 警告</span>`);
    el.innerHTML = lines.join("\n");
    loadHistory(name);
  } catch (e) {
    el.textContent = "自检失败：" + e.message;
  }
}

export async function runSyncAction(name) {
  const el = document.getElementById("issues-" + cssId(name));
  el.style.display = "block";
  el.textContent = "同步中…";
  try {
    const r = await runSync(name);
    el.innerHTML = `<span class="ok">已同步 ${r.scanned} 个档案文件（${r.changed} 更新基线 / ${r.unchanged} 无变化）</span>`;
  } catch (e) {
    el.textContent = "同步失败：" + e.message;
  }
}

/** 规范升级：结果（版本跃迁 + 段落级变更摘要）展示在卡片问题区，已是最新时不产生写入 */
export async function runUpgradeSpecAction(name) {
  const el = document.getElementById("issues-" + cssId(name));
  el.style.display = "block";
  el.textContent = "升级中…";
  try {
    const r = await runUpgradeSpec(name);
    if (r.conflictCount || r.deadFileSkipped) {
      const reason = r.conflictCount ? r.conflictCount + " 处冲突，需人工裁决" : "规范文件已删除，跳过物化";
      el.textContent = reason + "（v" + r.version + "）" + (r.upgraded ? "，决策记录：" + r.decisionPath : "，未重复写入");
      return;
    }
    if (!r.upgraded) {
      el.innerHTML = `<span class="ok">已是最新（v${esc(r.version)}），未产生任何写入</span>`;
      return;
    }
    const lines = [
      `<span class="ok">规范已升级：v${esc(r.fromVersion)} → v${esc(r.version)}</span>`,
      `<span class="dim">决策记录：${esc(r.decisionPath)}（D-${r.decisionSeq}）</span>`,
    ];
    for (const l of (r.summary ?? "").split("\n")) lines.push(`<span class="dim">${esc(l)}</span>`);
    el.innerHTML = lines.join("\n");
  } catch (e) {
    el.textContent = "升级失败：" + e.message;
  }
}

async function runStart(form) {
  const project = form.dataset.project;
  const fd = new FormData(form);
  const payload = {
    key: fd.get("key"),
    taskType: fd.get("taskType"),
    title: fd.get("title"),
    base: fd.get("base"),
    sessionId: fd.get("sessionId"),
    dependsOn: String(fd.get("dependsOn") || "").split(",").map((s) => s.trim()).filter(Boolean),
  };
  showResult(project, "开工登记中…", true);
  try {
    const r = await startFeature(project, payload);
    showResult(project, r.message, true);
    form.reset();
    form.querySelector('input[name="sessionId"]').value = sessionDefault();
    document.dispatchEvent(new CustomEvent("board:reload"));
  } catch (e) {
    showResult(project, "开工失败：" + e.message, false);
  }
}

async function runTransition(project, key, status) {
  showResult(project, `流转 ${key} → ${status}…`, true);
  try {
    const f = await updateStatus(project, { key, status });
    showResult(project, `${f.key} → ${f.status}`, true);
    document.dispatchEvent(new CustomEvent("board:reload"));
  } catch (e) {
    showResult(project, "流转失败：" + e.message, false);
  }
}

/** 历史自检趋势：SVG 柱状图（绿=通过，红=失败，高度∝错误数，悬停看详情） */
export async function loadHistory(name) {
  loadHandoffHistory(name);
  loadQualityHistory(name);
}

async function loadHandoffHistory(name) {
  const el = document.getElementById("chart-" + cssId(name));
  if (!el) return;
  try {
    const data = await fetchHandoffHistory(name);
    const runs = data.runs;
    if (!runs.length) {
      el.innerHTML = '<div class="title">交接自检趋势</div><div class="empty-hist">暂无自检记录——点「运行交接自检」产生第一条</div>';
      return;
    }
    const W = 1000, H = 54, n = runs.length;
    const bw = Math.max(2, Math.min(20, (W - 10) / n - 2));
    const step = (W - 10) / n;
    const bars = runs.map((r, i) => {
      const h = r.ok ? 8 : Math.min(H - 6, 10 + r.errors * 8 + r.warnings * 2);
      const x = 5 + i * step + (step - bw) / 2;
      const y = H - h;
      const time = r.createdAt.replace(" ", "T");
      const tip = new Date(time).toLocaleString("zh-CN") + (r.ok ? ` · 通过（${r.warnings} 警告）` : ` · 未通过（${r.errors} 错误 / ${r.warnings} 警告）`);
      return `<rect class="${r.ok ? "bar-ok" : "bar-fail"}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h}"><title>${esc(tip)}</title></rect>`;
    }).join("");
    const passRate = Math.round((runs.filter((r) => r.ok).length / n) * 100);
    const latest = runs[runs.length - 1];
    el.innerHTML = `<div class="title">交接自检趋势<span class="stats">最近 ${n} 次 · 通过率 <b>${passRate}%</b> · 最新 ${latest.createdAt}：${latest.ok ? "通过" : "未通过"}</span></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <line class="grid-line" x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}"/>
        ${bars}
      </svg>`;
  } catch (e) {
    el.innerHTML = '<div class="title">交接自检趋势</div><div class="empty-hist">历史加载失败：' + esc(e.message) + "</div>";
  }
}

/** 质量执行趋势：SVG 柱状图（绿=全部命令通过，红=存在失败/超时，悬停看失败命令名） */
async function loadQualityHistory(name) {
  const el = document.getElementById("qchart-" + cssId(name));
  if (!el) return;
  try {
    const data = await fetchQualityHistory(name);
    const runs = data.runs;
    if (!runs.length) {
      el.innerHTML = '<div class="title">质量执行趋势</div><div class="empty-hist">暂无质量执行记录——配置 .twig.json qualityCommands 后执行 twig run-quality</div>';
      return;
    }
    const W = 1000, H = 54, n = runs.length;
    const bw = Math.max(2, Math.min(20, (W - 10) / n - 2));
    const step = (W - 10) / n;
    const bars = runs.map((r, i) => {
      const h = r.ok ? 8 : Math.min(H - 6, 10 + r.failed.length * 8);
      const x = 5 + i * step + (step - bw) / 2;
      const y = H - h;
      const time = r.createdAt.replace(" ", "T");
      const tip = new Date(time).toLocaleString("zh-CN") + (r.ok ? " · 全部通过" : ` · 未通过（${r.failed.join("、")}）`);
      return `<rect class="${r.ok ? "bar-ok" : "bar-fail"}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h}"><title>${esc(tip)}</title></rect>`;
    }).join("");
    const passRate = Math.round((runs.filter((r) => r.ok).length / n) * 100);
    const latest = runs[runs.length - 1];
    el.innerHTML = `<div class="title">质量执行趋势<span class="stats">最近 ${n} 次 · 通过率 <b>${passRate}%</b> · 最新 ${latest.createdAt}：${latest.ok ? "全部通过" : "未通过（" + esc(latest.failed.join("、")) + "）"} · ${esc(data.evidence?.message ?? "")}</span></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <line class="grid-line" x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}"/>
        ${bars}
      </svg>`;
  } catch (e) {
    el.innerHTML = '<div class="title">质量执行趋势</div><div class="empty-hist">历史加载失败：' + esc(e.message) + "</div>";
  }
}
