// 工程选择页：新建工程 / 打开已有工程 / 最近工程，选完再进入编辑器。

export function formatCreatedAt(raw) {
  if (!raw) return "";
  const date = new Date(String(raw).replace(" ", "T"));
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function projectIndex(projects) {
  return new Map((projects || []).map((item) => [Number(item.id), item]));
}

export function resolveRecent(recentProjects, projects) {
  const byId = projectIndex(projects);
  const seen = new Set();
  const result = [];
  for (const item of recentProjects || []) {
    const id = Number(item.id);
    if (!byId.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(byId.get(id));
  }
  return result;
}

export function editorUrl(projectId) {
  return `./index.html?project=${encodeURIComponent(String(projectId))}`;
}

async function apiRequest(url, options = {}) {
  const response = await fetch(url, options);
  const type = response.headers.get("content-type") || "";
  const data = type.includes("application/json") ? await response.json() : null;
  if (!response.ok) {
    throw new Error((data && data.error) || `请求失败 (${response.status})`);
  }
  return data;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[ch]);
}

function projectRow(project, activeId) {
  const id = Number(project.id);
  const created = formatCreatedAt(project.created_at);
  const badge = id === activeId ? '<span class="project-badge">当前</span>' : "";
  const meta = created ? `创建于 ${escapeHtml(created)}` : "工程";
  return `<button class="project-item" type="button" data-project-id="${id}">`
    + `<span class="project-info"><span class="project-name"><span data-i18n-skip>${escapeHtml(project.name)}</span>${badge}</span>`
    + `<span class="project-meta">${meta}</span></span>`
    + '<span class="project-action">打开 →</span></button>';
}

export function initPicker() {
  const $ = (id) => document.getElementById(id);
  const statusEl = $("pickerStatus");
  const nameInput = $("newProjectName");
  const createBtn = $("btnCreateProject");
  const recentList = $("recentList");
  const recentEmpty = $("recentEmpty");
  const allList = $("allList");
  const emptyState = $("emptyState");
  const focusCreateBtn = $("btnFocusCreate");
  let busy = false;

  function showError(message) {
    statusEl.textContent = message || "操作失败，请重试";
    statusEl.classList.remove("hidden");
  }

  function clearError() {
    statusEl.textContent = "";
    statusEl.classList.add("hidden");
  }

  function setBusy(value) {
    busy = value;
    createBtn.disabled = value;
    document.querySelectorAll(".project-item").forEach((item) => {
      item.disabled = value;
    });
  }

  function openProject(id) {
    if (busy) return;
    setBusy(true);
    apiRequest(`/api/projects/${encodeURIComponent(String(id))}/activate`, {
      method: "POST",
    }).then(() => {
      window.location.assign(editorUrl(id));
    }).catch((error) => {
      setBusy(false);
      showError(`打开工程失败：${error.message}`);
    });
  }

  function render(data) {
    const projects = data.projects || [];
    const activeId = data.active_project_id == null ? null : Number(data.active_project_id);
    const recent = resolveRecent(data.recent_projects || [], projects);

    recentList.innerHTML = recent.map((item) => projectRow(item, activeId)).join("");
    recentEmpty.classList.toggle("hidden", recent.length > 0);
    allList.innerHTML = projects.map((item) => projectRow(item, activeId)).join("");
    emptyState.classList.toggle("hidden", projects.length > 0);

    document.querySelectorAll(".project-item").forEach((item) => {
      item.addEventListener("click", () => openProject(item.dataset.projectId));
    });
  }

  async function load() {
    try {
      const data = await apiRequest("/api/projects");
      render(data);

      // 路由恢复：/projects?project=<id> 指向具体工程时直接进入，避免多一步点击
      const requested = Number(new URLSearchParams(window.location.search).get("project"));
      if (Number.isInteger(requested) && requested > 0) {
        const byId = projectIndex(data.projects || []);
        if (byId.has(requested)) {
          openProject(requested);
        } else {
          showError("指定的工程不存在，请从下方选择其他工程");
          window.history.replaceState(null, "", "./projects.html");
        }
      }
    } catch (error) {
      showError(`读取工程列表失败：${error.message}`);
    }
  }

  async function create() {
    if (busy) return;
    clearError();
    setBusy(true);
    try {
      const data = await apiRequest("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: nameInput.value.trim() || "新项目" }),
      });
      window.location.assign(editorUrl(data.project.id));
    } catch (error) {
      setBusy(false);
      showError(`新建工程失败：${error.message}`);
    }
  }

  createBtn.addEventListener("click", create);
  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") create();
  });
  focusCreateBtn.addEventListener("click", () => nameInput.focus());

  load();
}

if (typeof document !== "undefined") {
  initPicker();
}
