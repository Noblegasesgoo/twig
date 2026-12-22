/** 档案文件视图：项目切换 + 文件夹树 + 编辑器（保存穿透：暂存 + 刷新同步基线）。 */
import { fetchFile, fetchFileList, fetchProjects, saveFileContent } from "./api.js";
import { cssId, esc, icon } from "./ui.js";

let generation = 0;
let currentProject = null; // 当前选中的项目名
let currentFile = null; // {project, path}

export function selectedFileProject() {
  return currentProject;
}

/** 进入文件视图时调用：加载项目列表并选中默认项目。 */
export async function initFilesView(project) {
  const request = ++generation;
  currentFile = null;
  currentProject = project ?? currentProject;
  resetEditor();
  const select = document.getElementById("file-project");
  select.innerHTML = "";
  const tree = document.getElementById("file-tree");
  tree.removeAttribute("role");
  tree.textContent = "加载中…";
  let data;
  try {
    data = await fetchProjects();
  } catch (error) {
    if (request !== generation) return;
    tree.setAttribute("role", "alert");
    tree.textContent = error.message;
    return;
  }
  if (request !== generation) return;
  select.innerHTML = data.projects
    .map((p) => `<option value="${esc(p.name)}"${p.name === currentProject ? " selected" : ""}>${esc(p.name)}</option>`)
    .join("");
  if (!data.projects.length) {
    currentProject = null;
    tree.innerHTML = '<div class="empty">尚未登记任何项目</div>';
    return;
  }
  if (!currentProject || !data.projects.some((p) => p.name === currentProject)) {
    currentProject = data.projects[0].name;
    select.value = currentProject;
  }
  await loadFileTree();
}

export async function loadFileTree() {
  const tree = document.getElementById("file-tree");
  const request = ++generation;
  try {
    tree.textContent = "加载中…";
    const list = await fetchFileList(currentProject);
    if (request !== generation) return;
    tree.innerHTML = list.files.length
      ? `<div class="tree">${renderChildren(buildTree(list.files), "")}</div>`
      : '<div class="empty">该项目暂无档案文件</div>';
  } catch (e) {
    if (request !== generation) return;
    tree.innerHTML = '<div class="empty">文件树加载失败：' + esc(e.message) + "</div>";
  }
}

// 文件数组不能占用合法目录名（如功能 key 为 __files）。
const fileEntries = Symbol("files");
function buildTree(files) {
  const root = Object.create(null);
  for (const full of files) {
    const parts = full.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      node[parts[i]] = node[parts[i]] ?? Object.create(null);
      node = node[parts[i]];
    }
    node[fileEntries] = node[fileEntries] ?? [];
    node[fileEntries].push({ name: parts[parts.length - 1], path: full });
  }
  return root;
}

/** 递归渲染树节点（文件夹在前，文件在后；默认全部展开）。 */
function renderChildren(node, depth) {
  const dirs = Object.keys(node).sort();
  const files = node[fileEntries] ?? [];
  const parts = [];
  for (const d of dirs) {
    const child = node[d];
    const count = countFiles(child);
    parts.push(`<div class="node" data-node="${cssId(d)}">
      <button class="row folder" aria-expanded="true" data-toggle><svg class="icon chev"><use href="#i-chevron"/></svg>${icon("folder")}<span class="label">${esc(d)}</span><span style="color:var(--faint);font-weight:400;font-size:11px">${count}</span></button>
      <div class="children">${renderChildren(child, depth + 1)}</div>
    </div>`);
  }
  for (const f of files) {
    const active = currentFile && currentFile.path === f.path ? " active" : "";
    parts.push(`<button class="row file${active}" data-path="${esc(f.path)}" title="${esc(f.path)}">${icon("file")}<span class="label">${esc(f.name)}</span></button>`);
  }
  return parts.join("");
}

function countFiles(node) {
  let n = (node[fileEntries] ?? []).length;
  for (const k of Object.keys(node)) n += countFiles(node[k]);
  return n;
}

/** 事件绑定：项目切换、文件夹折叠、文件选择。 */
export function bindFilesView() {
  document.getElementById("file-project").addEventListener("change", async (e) => {
    currentProject = e.target.value;
    currentFile = null;
    resetEditor();
    await loadFileTree();
  });
  document.getElementById("file-tree").addEventListener("click", (e) => {
    const folder = e.target.closest("button[data-toggle]");
    if (folder) {
      folder.setAttribute("aria-expanded", String(!folder.closest(".node").classList.toggle("node-collapsed")));
      return;
    }
    const file = e.target.closest("button.file");
    if (file) selectFile(currentProject, file.dataset.path);
  });
}

function resetEditor() {
  document.getElementById("editor").style.display = "none";
  document.getElementById("editor-placeholder").style.display = "";
  document.getElementById("editor-save").disabled = true;
  document.getElementById("editor-path").textContent = "（从左侧选择一个文件）";
  document.getElementById("editor-status").textContent = "";
}

async function selectFile(project, path) {
  resetEditor();
  const file = currentFile = { project, path };
  document.getElementById("editor-path").textContent = path;
  const status = document.getElementById("editor-status");
  status.className = "";
  status.textContent = "加载中…";
  try {
    const r = await fetchFile(project, path);
    if (file !== currentFile) return;
    file.previous = r.content;
    document.getElementById("editor").value = r.content;
    document.getElementById("editor").style.display = "";
    document.getElementById("editor-placeholder").style.display = "none";
    document.getElementById("editor-save").disabled = false;
    status.textContent = r.content.length + " 字符";
    for (const b of document.querySelectorAll("button.file")) b.classList.toggle("active", b.dataset.path === path);
  } catch (e) {
    if (file !== currentFile) return;
    status.className = "error";
    status.textContent = "加载失败：" + e.message;
  }
}

export async function saveFile() {
  const file = currentFile;
  if (!file || file.previous === undefined) return;
  const status = document.getElementById("editor-status");
  const btn = document.getElementById("editor-save");
  btn.disabled = true;
  status.className = "";
  status.textContent = "保存中…";
  try {
    const content = document.getElementById("editor").value;
    await saveFileContent(file.project, file.path, content, file.previous);
    if (file !== currentFile) return;
    file.previous = content;
    status.className = "saved";
    status.textContent = "已保存并暂存（同步基线已刷新）";
  } catch (e) {
    if (file !== currentFile) return;
    status.className = "error";
    status.textContent = "保存失败：" + e.message;
  } finally {
    if (file === currentFile) btn.disabled = false;
  }
}
