/** UI 共享层：转义、DOM id、SVG 图标引用、状态渲染。 */

export const STATUS_ORDER = { "阻塞": 0, "排队中": 1, "开发中": 2, "验证中": 3, "待确认": 4, "待澄清": 5, "已完成": 6, "未建档": 7 };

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
