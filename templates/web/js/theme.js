/** 主题模块：亮/暗切换，localStorage 持久化，默认暗色。 */

const STORAGE_KEY = "devguard-theme";

export function currentTheme() {
  return localStorage.getItem(STORAGE_KEY) ?? "dark";
}

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(STORAGE_KEY, theme);
  const btn = document.getElementById("theme-toggle");
  if (btn) {
    btn.dataset.theme = theme;
    btn.title = theme === "dark" ? "切换为亮色" : "切换为暗色";
  }
}

/** 初始化并绑定顶栏切换按钮（太阳/月亮图标在 index.html 图标库中）。 */
export function initTheme() {
  // URL ?theme=light|dark 可覆盖默认值（便于分享链接与截图）
  const param = new URLSearchParams(location.search).get("theme");
  if (param === "light" || param === "dark") {
    applyTheme(param);
  } else {
    applyTheme(currentTheme());
  }
  document.getElementById("theme-toggle").addEventListener("click", () => {
    applyTheme(currentTheme() === "dark" ? "light" : "dark");
  });
}
