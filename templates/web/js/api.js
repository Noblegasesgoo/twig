/** API 层：全部 fetch 封装集中于此，视图层不直接写 URL。 */

async function getJSON(url) {
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

export function fetchOverview() {
  return getJSON("/api/overview");
}

export function fetchProjects() {
  return getJSON("/api/projects");
}

export function runHandoff(project) {
  return postJSON("/api/handoff/" + encodeURIComponent(project));
}

export function runSync(project) {
  return postJSON("/api/sync/" + encodeURIComponent(project));
}

export function inspect(view, project, query = {}) {
  return getJSON("/api/" + view + "/" + encodeURIComponent(project) + "?" + new URLSearchParams(query));
}

export function operate(project, payload) {
  return postJSON("/api/operate/" + encodeURIComponent(project), payload);
}

export function runUpgradeSpec(project, plan) {
  if (plan) return operate(project, { action: "upgrade", plan });
  return postJSON("/api/upgrade-spec/" + encodeURIComponent(project));
}

export function startFeature(project, payload) {
  return postJSON("/api/start-feature/" + encodeURIComponent(project), payload);
}

export function updateStatus(project, payload) {
  return postJSON("/api/update-status/" + encodeURIComponent(project), payload);
}

export function fetchHandoffHistory(project, limit = 50) {
  return getJSON(`/api/handoff-history/${encodeURIComponent(project)}?limit=${limit}`);
}

export function fetchQualityHistory(project, limit = 50) {
  return getJSON(`/api/quality-history/${encodeURIComponent(project)}?limit=${limit}`);
}

export function fetchFileList(project) {
  return getJSON("/api/files/" + encodeURIComponent(project));
}

export function fetchFile(project, path) {
  return getJSON(`/api/file/${encodeURIComponent(project)}?path=${encodeURIComponent(path)}`);
}

export async function saveFileContent(project, path, content, previous, target) {
  const res = await fetch(`/api/file/${encodeURIComponent(project)}?path=${encodeURIComponent(path)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, content, previous, target }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}
