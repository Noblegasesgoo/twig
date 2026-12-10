/** 功能看板视图：项目卡片、功能表、交接自检、趋势图。 */
import { fetchHandoffHistory, fetchQualityHistory, runHandoff, runSync, runUpgradeSpec } from "./api.js";
import { STATUS_ORDER, cssId, esc, icon, statusCell } from "./ui.js";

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

function featureRow(f) {
  const rowClass = f.status === "排队中" ? "queued" : f.status === "阻塞" ? "blocked" : "";
  const branch = f.branch
    ? `<span class="branch">${icon("branch")}${esc(f.branch)}</span>`
    : '<span class="dash">—</span>';
  const lock = f.lock
    ? `<span class="lock">${icon("lock")}${esc(f.lock.sessionId)}</span>`
    : '<span class="dash">—</span>';
  const deps = f.blockedBy && f.blockedBy.length
    ? f.blockedBy.map((d) => `<span class="dep">等 ${esc(d)}</span>`).join("")
    : '<span class="dash">—</span>';
  const open = f.openChecklistItems ? f.openChecklistItems.length : 0;
  const updated = f.updatedAt ? new Date(f.updatedAt.replace(" ", "T")).toLocaleString("zh-CN") : "—";
  return `<tr class="${rowClass}">
    <td><span class="fkey">${esc(f.key)}</span>${f.title ? `<br><span class="ftitle">${esc(f.title)}</span>` : ""}</td>
    <td>${statusCell(f.status)}</td>
    <td>${branch}</td>
    <td>${lock}</td>
    <td>${deps}</td>
    <td><span class="num">${open}</span></td>
    <td class="dim-cell">${esc(f.mainSession || "—")}</td>
    <td class="dim-cell">${updated}</td>
  </tr>`;
}

function projectHtml(p) {
  const feats = [...p.features].sort(
    (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || a.key.localeCompare(b.key),
  );
  const table = p.features.length
    ? `<div class="table-wrap"><table>
        <thead><tr><th>功能</th><th>状态</th><th>分支</th><th>主处理锁</th><th>依赖</th><th>未勾验收</th><th>主 Session</th><th>更新时间</th></tr></thead>
        <tbody>${feats.map(featureRow).join("")}</tbody>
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
      </span>
    </div>
    <div class="chart" id="chart-${cssId(p.name)}"><div class="title">交接自检趋势<span class="stats">加载中…</span></div></div>
    <div class="chart" id="qchart-${cssId(p.name)}"><div class="title">质量执行趋势<span class="stats">加载中…</span></div></div>
    ${table}
    <div class="issues" id="issues-${cssId(p.name)}" style="display:none"></div>
  </section>`;
}

/** 事件委托：项目卡片上的自检/同步/升级按钮（动态生成内容统一走这里） */
export function bindBoardActions() {
  document.getElementById("main").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const { action, project } = btn.dataset;
    if (action === "check") runCheck(project);
    if (action === "sync") runSyncAction(project);
    if (action === "upgrade-spec") runUpgradeSpecAction(project);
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
    el.innerHTML = `<div class="title">质量执行趋势<span class="stats">最近 ${n} 次 · 通过率 <b>${passRate}%</b> · 最新 ${latest.createdAt}：${latest.ok ? "全部通过" : "未通过（" + esc(latest.failed.join("、")) + "）"}</span></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <line class="grid-line" x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}"/>
        ${bars}
      </svg>`;
  } catch (e) {
    el.innerHTML = '<div class="title">质量执行趋势</div><div class="empty-hist">历史加载失败：' + esc(e.message) + "</div>";
  }
}
