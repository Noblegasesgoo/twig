/** UI 共享层：转义、DOM id、SVG 图标引用、状态渲染。 */

export const STATUS_ORDER = { "阻塞": 0, "排队中": 1, "开发中": 2, "验证中": 3, "待确认": 4, "待澄清": 5, "已完成": 6, "未建档": 7 };

/** 任务类型（与服务端 TASK_TYPES 一致，提交前由服务端枚举校验兜底） */
export const TASK_TYPES = ["新需求", "延续", "变更", "缺陷", "重构", "验证续作"];

/** 持有时长的人话格式：不足两天用小时，否则用「X 天 Y 小时」（与服务端 formatHeldAge 一致） */
export function formatAge(ms) {
  const hours = ms / 3600000;
  if (hours < 48) return `${hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10} 小时`;
  const days = Math.floor(hours / 24);
  const rest = Math.round(hours % 24);
  return rest > 0 ? `${days} 天 ${rest} 小时` : `${days} 天`;
}

/** HTML 转义（所有用户/仓库数据进 DOM 前必须过此函数） */
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** SVG 图标引用（图标库定义在 index.html 的 <symbol> 中） */
export const icon = (name, cls = "icon") => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;

/** 项目名 → 安全 DOM id */
export const cssId = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_");

/** 状态渲染：色点 + 文字（Linear 式），色点类名与 CSS 变量语义一致 */
export function statusCell(status) {
  return `<span class="dot d-${esc(status)}"></span><span class="status-label">${esc(status)}</span>`;
}

/** 简单的事件委托辅助：为动态内容绑定点击 */
export function onClick(id, handler) {
  const el = typeof id === "string" ? document.getElementById(id) : id;
  if (el) el.addEventListener("click", handler);
}
