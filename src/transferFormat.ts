import type { handoff, resume } from "./services/transferService.js";

function list<T>(group: { items: T[]; omitted: number }, render: (item: T) => string) {
  return group.items.map(item => {
    const text = render(item);
    return text.length > 160 ? text.slice(0, 160) + `…（省略 ${text.length - 160} 字）` : text;
  }).join("、") + (group.omitted ? `（另省略 ${group.omitted} 项）` : "");
}

function plain(text: string) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

export function formatHandoff(r: ReturnType<typeof handoff>) {
  const lines = r.gate.issues.items.map(i => `[${i.level}] ${i.message}`);
  if (r.gate.issues.omitted) lines.push(`另省略 ${r.gate.issues.omitted} 项`);
  if (r.ok) {
    lines.push(`已交接 ${r.key} S-${r.seq} · ${r.at} · ${r.path}`);
    if (r.needsStaging) lines.push("请检查并显式暂存上述会话记录，再运行 twig check");
  } else lines.push(`未交接，门禁有 ${r.gate.errors} 项错误，未更新基线`);
  return lines.map(plain).join("\n");
}

export function formatResume(r: ReturnType<typeof resume>) {
  const { project, current, last, changes } = r;
  const { spec, feature: f, git, open, decisions, quality: q } = current;
  const lines = [`${project.name} / ${f.key} · ${project.archiveLocation} · ${r.directory}`];
  if (last) {
    const { note, baseline: b } = last;
    lines.push(`上次交接（会话记录.md S-${last.seq} · ${last.at} · ${note.session || "未署名"}）`,
      `  当时 ${b.feature.status} · 规范 ${b.spec.version ?? "未知"} · ${b.git.branch ?? "—"} @ ${b.git.head?.slice(0, 10) ?? "—"}`,
      `  进展 ${note.progress}`, `  当时阻塞 ${note.blockers || "未填写"}（需复核）`, `  建议下一步 ${note.next}`);
  }
  if (r.latestSession) lines.push(`另见普通会话 S-${r.latestSession.seq} ${r.latestSession.title}`);
  lines.push(...formatChanges(changes));
  lines.push(`当前 ${f.status} · 功能分支 ${f.branch || "未登记"} · Git ${git.branch ?? "—"} @ ${git.head?.slice(0, 10) ?? "—"}`,
    `  规范 ${spec.version ?? "未知"} · ${spec.path}`,
    `  主锁 ${f.lock?.sessionId ?? "无"}${f.lock?.stale ? "（疑似超时）" : ""} · 依赖 ${list(f.dependsOn, String) || "无"} · 等待 ${list(f.blockedBy, String) || "无"}`,
    "  验收清单.md 待办 " + (open ? list(open, i => "#" + i.line + " " + i.text) || "无" : "未知"),
    "  决策记录.md " + (decisions ? list(decisions, d => "D-" + d.seq + " " + d.title) || "无" : "未知"),
    "  质量 " + (q.ok === null ? (q.configured ? "无记录，请运行 twig run-quality" : "无记录") :
      `上次${q.ok ? "通过" : "失败"} · ${q.createdAt} · ${q.evidence?.message ?? "时效未知"}`));
  if (q.ok === false && q.evidence?.state === "current") lines.push("  请修复失败并重跑 twig run-quality");
  lines.push(...r.warnings.map(w => "[WARN] " + w));
  return lines.map(plain).join("\n");
}

export function formatChanges(changes: ReturnType<typeof resume>["changes"]) {
  const lines: string[] = [];
  if (changes) {
    const { git: g, checklist: c } = changes;
    lines.push("交接后变化（Git 为项目范围）" + ({ changed: "", unchanged: " 无变化", unknown: " 部分未知" })[changes.state]);
    if (g.reason) lines.push(g.reason);
    if (g.commits?.items.length) lines.push("  新提交 " + list(g.commits, id => id.slice(0, 10)));
    if (g.committed?.items.length) lines.push("  提交净变化 " + list(g.committed, i => i.status + " " + i.path));
    if (g.files?.items.length) lines.push("  工作区 " + list(g.files, i => [
      i.change === "no-longer-dirty" && "不再列为改动", i.staged && "已暂存", i.unstaged && "未暂存",
      i.untracked && "未跟踪", i.deleted && "删除", i.path,
    ].filter(Boolean).join(" ")));
    if (c) {
      for (const [label, items] of [["新增", c.added], ["勾选", c.checked], ["重开", c.reopened]] as const) {
        if (items.items.length) lines.push("  验收" + label + " " + list(items, i => i.text));
      }
      if (c.removed) lines.push(`  验收移除 ${c.removed} 项`);
    }
    if (changes.decisions?.items.length) lines.push("  新决策 " + list(changes.decisions, d => "D-" + d.seq + " " + d.title));
    if (changes.specChanged) lines.push("  规范变化");
    if (changes.featureChanged) lines.push("  功能状态、分支、依赖或锁变化");
    if (changes.qualityChanged) lines.push("  质量结果或证据时效变化");
  }
  return lines.map(plain);
}
