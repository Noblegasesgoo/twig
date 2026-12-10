/** 入口：主题、数据加载、页签路由、事件绑定、自动刷新。 */
import { fetchOverview } from "./api.js";
import { bindBoardActions, loadHistory, renderBoard } from "./board.js";
import { bindFilesView, initFilesView, saveFile } from "./files.js";
import { initTheme } from "./theme.js";
import { cssId } from "./ui.js";

const PROJECTS = [];

async function load() {
  try {
    const data = await fetchOverview();
    document.getElementById("updated").textContent = "更新于 " + new Date(data.generatedAt).toLocaleTimeString("zh-CN");
    PROJECTS.length = 0;
    PROJECTS.push(...renderBoard(data.projects));
    PROJECTS.forEach((name) => loadHistory(name));
    applyFilter();
  } catch (e) {
    document.getElementById("main").innerHTML = '<div class="empty">加载失败：' + e.message + "</div>";
  }
}

function applyFilter() {
  const q = document.getElementById("filter").value.trim().toLowerCase();
  for (const name of PROJECTS) {
    const el = document.getElementById("project-" + cssId(name));
    if (el) el.style.display = !q || name.toLowerCase().includes(q) ? "" : "none";
  }
}

function switchView(view) {
  const isFiles = view === "files";
  document.getElementById("tab-board").classList.toggle("active", !isFiles);
  document.getElementById("tab-files").classList.toggle("active", isFiles);
  document.getElementById("main").style.display = isFiles ? "none" : "";
  document.getElementById("files-view").style.display = isFiles ? "" : "none";
  document.getElementById("search-box").style.visibility = isFiles ? "hidden" : "";
  if (location.hash !== "#" + view) history.replaceState(null, "", "#" + view);
  if (isFiles) initFilesView().catch((e) => {
    document.getElementById("file-tree").innerHTML = '<div class="empty">加载失败：' + e.message + "</div>";
  });
}

// ---- 事件绑定 ----
initTheme();
document.getElementById("tab-board").addEventListener("click", () => switchView("board"));
document.getElementById("tab-files").addEventListener("click", () => switchView("files"));
document.getElementById("filter").addEventListener("input", applyFilter);
document.querySelector('button[data-role="refresh"]').addEventListener("click", load);
document.addEventListener("board:reload", load); // 开工/流转成功后由 board.js 触发刷新
document.getElementById("editor-save").addEventListener("click", saveFile);
bindBoardActions();
bindFilesView();

window.addEventListener("hashchange", () => switchView(location.hash === "#files" ? "files" : "board"));

// ---- 启动 ----
load();
if (location.hash === "#files") switchView("files");
setInterval(load, 30000);
