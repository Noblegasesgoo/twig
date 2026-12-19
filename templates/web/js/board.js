/** 复用看板的规范升级结果和趋势图。 */
import { fetchHandoffHistory, fetchQualityHistory, runUpgradeSpec } from "./api.js";
import { cssId, esc } from "./ui.js";

/** 规范升级：结果（版本跃迁 + 段落级变更摘要）展示在卡片问题区，已是最新时不产生写入 */
export async function runUpgradeSpecAction(name, plan) {
  const el = document.getElementById("issues-" + cssId(name));
  el.style.display = "block";
  el.textContent = "升级中…";
  try {
    const r = await runUpgradeSpec(name, plan);
    if (r.conflictCount || r.deadFileSkipped) {
      const reason = r.conflictCount ? r.conflictCount + " 处冲突，需人工裁决" : "规范文件已删除，跳过物化";
      el.textContent = reason + "（v" + r.version + "）" + (r.upgraded ? "，决策记录：" + r.decisionPath : "，未重复写入");
      return;
    }
    if (r.status?.includes("跳过")) { el.textContent = r.status; return; }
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
    el.innerHTML = `<div class="title">交接自检趋势<span class="stats">最近 ${n} 次 · 通过率 <b>${passRate}%</b> · 最新 ${esc(latest.createdAt)}：${latest.ok ? "通过" : "未通过"}</span></div>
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
    el.innerHTML = `<div class="title">质量执行趋势<span class="stats">最近 ${n} 次 · 通过率 <b>${passRate}%</b> · 最新 ${esc(latest.createdAt)}：${latest.ok ? "全部通过" : "未通过（" + esc(latest.failed.join("、")) + "）"} · ${esc(data.evidence?.message ?? "")}</span></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <line class="grid-line" x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}"/>
        ${bars}
      </svg>`;
  } catch (e) {
    el.innerHTML = '<div class="title">质量执行趋势</div><div class="empty-hist">历史加载失败：' + esc(e.message) + "</div>";
  }
}
