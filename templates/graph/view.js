"use strict";
const $ = id => document.getElementById(id);
const report = JSON.parse($("data").textContent);
const { nodes, edges, roots, files, unresolved, skipped, reused } = report;
const byId = new Map(nodes.map(node => [node.id, node]));
const kinds = { file: "文件", symbol: "符号", endpoint: "接口" };
const icons = { file: "▤", symbol: "ƒ", endpoint: "⇄" };
const colors = { file: "#235e9c", symbol: "#166541", endpoint: "#77439c" };
const verbs = { calls: "调用", requests: "请求", handles: "处理", imports: "导入", depends: "依赖" };
const proofs = { relative: "相对路径", local: "本地解析", type: "类型解析", implementation: "唯一实现", route: "路由匹配", gateway: "网关推断" };
const graph = $("graph"), scene = $("scene"), search = $("search"), results = $("results");
const start = roots[0] ?? edges[0]?.from ?? nodes[0]?.id;
const trail = [];
// Keep the full path in the inspector when there isn't room for it on the canvas.
let compact, halfWidth, halfHeight, column, rowHeight;
function measure() {
  compact = graph.clientWidth < 640;
  halfWidth = compact ? 68 : 106;
  halfHeight = compact ? 28 : 45;
  column = compact ? 178 : 324;
  rowHeight = compact ? 72 : 116;
}
let active, scale, x, y, width, height;

function add(parent, tag, text, css) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (css) el.className = css;
  parent.append(el);
  return el;
}
function svg(parent, tag, attrs, text) {
  const el = document.createElementNS(graph.namespaceURI, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  if (text != null) el.textContent = text;
  parent.append(el);
  return el;
}
function kind(parent, key) {
  add(parent, "span", icons[key] + " " + kinds[key], "kind " + key);
}
function path(node, line = node.line) {
  return node.repo + "/" + node.source + ":" + line;
}
function entry(parent, node, edge) {
  const button = add(parent, "button", null, "entry");
  if (edge) add(button, "em", verbs[edge.kind] + " · " + proofs[edge.evidence]);
  add(button, "b", node.name);
  add(button, "small", path(node));
  if (edge) add(button, "small", "发生于 " + path(byId.get(edge.from), edge.line));
  button.onclick = () => select(node.id);
}
function showResults() {
  const q = search.value.trim().toLowerCase();
  results.replaceChildren();
  results.hidden = false;
  for (const node of nodes) {
    if ((node.name + " " + path(node)).toLowerCase().includes(q)) entry(results, node);
  }
  if (!results.childElementCount) add(results, "p", "报告中没有匹配的节点");
}
search.onfocus = search.oninput = search.onclick = showResults;
search.onkeydown = e => {
  if (e.isComposing) return;
  if (e.key === "Enter") results.querySelector("button")?.click();
  if (e.key === "ArrowDown") { e.preventDefault(); results.querySelector("button")?.focus(); }
};
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && !results.hidden) { search.focus(); results.hidden = true; }
});
for (const event of ["focusin", "pointerdown"]) {
  document.addEventListener(event, e => { if (!e.target.closest(".search")) results.hidden = true; });
}

function transform() {
  scene.setAttribute("transform", "translate(" + x + " " + y + ") scale(" + scale + ")");
  $("scale").value = Math.round(scale * 100) + "%";
  $("plus").disabled = scale >= 2.5;
  $("minus").disabled = scale <= .12;
}
function reset() {
  scale = Math.max(.6, Math.min(1.15, (graph.clientWidth - 24) / width, (graph.clientHeight - 80) / height));
  x = graph.clientWidth / 2;
  y = graph.clientHeight / 2 - 14;
  transform();
}
function zoom(factor, cx = graph.clientWidth / 2, cy = graph.clientHeight / 2) {
  const next = Math.max(.12, Math.min(2.5, scale * factor));
  x = cx + (x - cx) * next / scale;
  y = cy + (y - cy) * next / scale;
  scale = next;
  transform();
}
$("reset").onclick = reset;
$("plus").onclick = () => zoom(1.2);
$("minus").onclick = () => zoom(1 / 1.2);
graph.onwheel = e => {
  e.preventDefault();
  const rect = graph.getBoundingClientRect();
  zoom(Math.exp(-Math.sign(e.deltaY) * .12), e.clientX - rect.left, e.clientY - rect.top);
};
let drag;
graph.onpointerdown = e => {
  if (e.button !== 0 || e.target.closest(".node")) return;
  graph.setPointerCapture(e.pointerId);
  graph.classList.add("dragging");
  drag = { dx: e.clientX - x, dy: e.clientY - y };
};
graph.onpointermove = e => {
  if (!drag || !graph.hasPointerCapture(e.pointerId)) return;
  x = e.clientX - drag.dx;
  y = e.clientY - drag.dy;
  transform();
};
graph.onlostpointercapture = () => { drag = null; graph.classList.remove("dragging"); };
graph.onkeydown = e => {
  if (e.key === "+" || e.key === "=") zoom(1.2);
  else if (e.key === "-") zoom(1 / 1.2);
  else if (e.key === "ArrowUp") y += 40;
  else if (e.key === "ArrowDown") y -= 40;
  else if (e.key === "ArrowLeft") x += 40;
  else if (e.key === "ArrowRight") x -= 40;
  else return;
  e.preventDefault();
  transform();
};

function label(parent, x, y, text, fill, size, weight = 400) {
  const maxWidth = halfWidth * 2 - (compact ? 12 : 26);
  const el = svg(parent, "text", { x, y, fill, "font-size": size, "font-weight": weight, "text-anchor": "middle" }, text);
  const chars = Array.from(text);
  if (el.getComputedTextLength() > maxWidth) {
    let lo = 0, hi = chars.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      el.textContent = chars.slice(0, mid).join("") + "…";
      if (el.getComputedTextLength() <= maxWidth) lo = mid;
      else hi = mid;
    }
    el.textContent = chars.slice(0, lo).join("") + "…";
  }
}
function drawNode(node, cx, cy, current = false) {
  const title = node.name + " • " + path(node);
  const g = svg(scene, "g", { transform: "translate(" + cx + " " + cy + ")", "aria-label": title });
  if (!current) {
    g.setAttribute("class", "node");
    g.setAttribute("role", "button");
    g.setAttribute("tabindex", "0");
    g.onclick = () => select(node.id);
    g.onkeydown = e => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(node.id); }
    };
  }
  svg(g, "title", {}, title);
  svg(g, "rect", { x: -halfWidth, y: -halfHeight, width: 2 * halfWidth, height: 2 * halfHeight, rx: 13, stroke: current ? "#153e32" : "#a9c3b5", fill: current ? "#153e32" : "white" });
  label(g, 0, compact ? -6 : -21, icons[node.kind] + " " + kinds[node.kind], current ? "#97df9a" : colors[node.kind], compact ? 15 : 13, 600);
  label(g, 0, compact ? 16 : 5, node.name, current ? "white" : "#172f28", compact ? 18 : 16, 600);
  if (!compact) label(g, 0, 27, path(node), current ? "#d6ebe0" : "#536a62", 12);
}
// One branch per neighbor, retaining every call site in the inspector.
function branch(list, side, center) {
  const title = side < 0 ? "上游" : "下游";
  const group = add($("links"), "div");
  add(add(group, "h3", title), "span", list.length + " 条关系");
  if (!list.length) add(group, "p", "报告中暂无直接" + title);
  const neighbors = new Map();
  for (const edge of list) {
    const id = side < 0 ? edge.from : edge.to;
    entry(group, byId.get(id), edge);
    if (!neighbors.has(id)) neighbors.set(id, []);
    neighbors.get(id).push(edge);
  }
  let index = 0;
  const col = center + side * column;
  const top = -(neighbors.size - 1) * rowHeight / 2;
  if (list.length) label(scene, col, top - halfHeight - 21, title, "#536a62", compact ? 17 : 14, 600);
  for (const [id, links] of neighbors) {
    const cy = top + index++ * rowHeight;
    const x1 = side < 0 ? col + halfWidth : center + halfWidth;
    const y1 = side < 0 ? cy : 0, y2 = side < 0 ? 0 : cy;
    const gap = column - 2 * halfWidth;
    const curve = [gap * .6, 0, gap * .4, y2 - y1, gap - 2, y2 - y1];
    const d = "M" + x1 + " " + y1 + " c" + curve.join(" ");
    svg(scene, "path", { d, stroke: "#52836d", "stroke-width": 1.7, fill: "none", "marker-end": "url(#arrow)" });
    if (!compact && neighbors.size <= 4) {
      const text = links.length > 1 ? links.length + " 条" : verbs[links[0].kind];
      svg(scene, "rect", { x: x1 + 31, y: cy / 2 - 11, width: 48, height: 22, rx: 6, fill: "#e4f2e9" });
      label(scene, x1 + 55, cy / 2 + 5, text, "#165d40", 13);
    }
    drawNode(byId.get(id), col, cy);
  }
  return neighbors.size;
}
function select(id, remember = true) {
  results.hidden = true;
  search.value = "";
  if (remember && active && active !== id) trail.push(active);
  active = id;
  $("back").disabled = !trail.length;
  $("home").disabled = !trail.length && id === start;
  $("detail").replaceChildren();
  $("links").replaceChildren();
  scene.replaceChildren();
  const node = byId.get(id);
  kind($("detail"), node.kind);
  add($("detail"), "h3", node.name);
  add($("detail"), "small", path(node));
  const incoming = edges.filter(edge => edge.to === id);
  const outgoing = edges.filter(edge => edge.from === id);
  measure();
  const center = (Number(!!incoming.length) - Number(!!outgoing.length)) * column / 2;
  const left = branch(incoming, -1, center), right = branch(outgoing, 1, center);
  label(scene, center, -halfHeight - 21, "当前节点", "#166541", compact ? 17 : 14, 600);
  drawNode(node, center, 0, true);
  width = 2 * halfWidth + 8 + (Number(!!left) + Number(!!right)) * column;
  height = 2 * halfHeight + 60 + (Math.max(left, right, 1) - 1) * rowHeight;
  reset();
  if (remember) graph.focus({ preventScroll: true });
  $("detail").parentElement.scrollTop = 0;
}
$("home").onclick = () => { trail.length = 0; select(start, false); };
$("back").onclick = () => select(trail.pop(), false);
$("counts").textContent = nodes.length + " 个节点　" + edges.length + " 条关系";
$("stats").textContent = "扫描 " + files + " 个文件" + (reused == null ? "" : "　复用 " + reused) + "　未解析 " + unresolved + "　跳过 " + skipped;
$("warning").hidden = !report.truncated;
for (const key of Object.keys(kinds)) kind($("legend"), key);
if (nodes.length) {
  select(start, false);
  new ResizeObserver(() => {
    if (compact !== (graph.clientWidth < 640)) select(active, false);
    else reset();
  }).observe(graph);
} else {
  $("empty").hidden = false;
  $("graph").remove();
  document.querySelector(".zoom").remove();
  $("hint").remove();
  document.querySelector("aside").remove();
  search.disabled = true;
}
