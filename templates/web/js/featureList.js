import { esc, icon, statusCell } from "./ui.js";

const filters = {
  all: "全部功能", review: "可复核接手", restart: "可重新开工", clarify: "待确认",
  held: "已持锁", blocked: "受阻", done: "已完成", stale: "锁已超时", conflict: "范围交叠",
};

// 兼容复用旧版 twig web 的桌面端。登记会话不代表当前的持锁者。
export function featureAction(f) {
  if (f.action) return f.action;
  if (f.blockedBy.length || f.status === "阻塞") return "blocked";
  if (f.lock) return "held";
  if (f.status === "排队中") return "restart";
  if (f.status === "已完成") return "done";
  return ["开发中", "验证中"].includes(f.status) ? "review" : "clarify";
}

// 先限定搜索范围再统计各筛选项。超时、交叠可与任一行动分类同时命中。
export function featureList(features, query, filter) {
  const needle = query.trim().toLowerCase();
  const counts = Object.fromEntries(Object.keys(filters).map(id => [id, 0]));
  const rows = [];
  features.forEach((f, index) => {
    if (needle && ![f.key, f.title, f.branch, f.mainSession, f.lock?.sessionId]
      .some(value => value?.toLowerCase().includes(needle))) return;
    const action = featureAction(f);
    const tags = ["all", action];
    if (f.lock?.stale) tags.push("stale");
    if (f.conflicts.length) tags.push("conflict");
    for (const id of tags) counts[id]++;
    if (tags.includes(filter)) rows.push({ f, index, action });
  });
  return {
    rows,
    options: Object.entries(filters).map(([id, label]) =>
      `<option value="${id}"${id === filter ? " selected" : ""}>${label} (${counts[id]})</option>`).join(""),
  };
}

export function featureRow({ f, index, action }) {
  const lock = f.lock ? `${icon("lock")} ${esc(f.lock.sessionId)}${f.lock.stale ? " · 超时" : ""}` : "";
  const label = filters[action] === f.status ? "无锁" : esc(filters[action]);
  const state = action === "held" ? lock : [label, lock].filter(Boolean).join(" · ");
  return `<button type="button" data-index="${index}">
    <span class="row-title"><strong>${esc(f.key)}</strong><span>${statusCell(f.status)}</span></span>
    ${f.title && f.title !== f.key ? `<span>${esc(f.title)}</span>` : ""}
    <span>${state}${f.blockedBy.length ? " · 等待 " + esc(f.blockedBy.join("、")) : ""}</span>
    ${f.conflicts.length ? `<b>交叠 · ${esc([...new Set(f.conflicts.map(c => c.key))].join("、"))}</b>` :
      f.lock && !f.paths.length ? "<span>范围未知</span>" : ""}
  </button>`;
}

export function dependencyDetails(f, features) {
  const byKey = new Map(features.map(item => [item.key, item]));
  const link = key => {
    const other = byKey.get(key);
    if (!other || other === f) return esc(key);
    return `<button type="button" data-dependency="${esc(key)}">${esc(key)}</button>`;
  };
  const waiting = f.waitingOnMe ?? features.filter(item => item.blockedBy.includes(f.key)).map(item => item.key);
  const labels = { missing: "缺少登记", unfinished: "未完成", cycle: "循环依赖", limit: "达到追溯上限" };
  const paths = f.trace?.paths ?? f.blockedBy.map(key => ({
    kind: byKey.has(key) ? "unfinished" : "missing", path: [f.key, key],
  }));
  const chains = paths.map(({ kind, path, status }) => {
    const end = byKey.get(path.at(-1));
    const reason = kind === "unfinished" ? status || end?.status || labels.unfinished : labels[kind];
    const holder = end?.lock ? ` · ${esc(end.lock.sessionId)} 持锁${end.lock.stale ? "（超时）" : ""}` : "";
    return `<li>${path.map(link).join(" → ")} <span class="secondary">${esc(reason)}${holder}</span></li>`;
  });
  // 多个直接依赖可汇合到同一个根因，路径去重后仍需保留其他上游的入口。
  const traced = new Set(paths.map(({ path }) => path[1]));
  const untraced = f.blockedBy.filter(key => !traced.has(key));
  const ready = f.dependsOn.filter(key => key !== f.key && !f.blockedBy.includes(key));
  return `${chains.length ? `<dt>等待路径</dt><dd><ul class="dependency-paths">${chains.join("")}</ul>
    ${f.trace?.omitted ? `另有 ${esc(f.trace.omitted)} 条路径未显示` : ""}</dd>` : ""}
    ${untraced.length ? `<dt>仍在等待</dt><dd>${untraced.map(link).join("、")}</dd>` : ""}
    ${ready.length ? `<dt>已就绪依赖</dt><dd>${ready.map(link).join("、")}</dd>` : ""}
    ${!f.blockedBy.length && !ready.length ? "<dt>依赖</dt><dd>无</dd>" : ""}
    ${waiting.length ? `<dt>等待本功能</dt><dd>${waiting.map(link).join("、")}</dd>` : ""}`;
}
