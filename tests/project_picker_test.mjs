// 工程选择页前端回归测试：node --test tests/project_picker_test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  editorUrl,
  formatCreatedAt,
  projectIndex,
  resolveRecent,
} from "../static/js/projects.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = (relativePath) => readFileSync(resolve(ROOT, relativePath), "utf8");

test("工程选择页提供新建、最近工程、全部工程与空状态入口", () => {
  const html = source("static/projects.html");
  for (const id of [
    "newProjectName", "btnCreateProject", "recentList", "recentEmpty",
    "allList", "emptyState", "btnFocusCreate", "pickerStatus",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `缺少 ${id}`);
  }
  assert.ok(html.includes("/static/js/projects.js"));
  assert.ok(!html.includes("/static/js/boot.js"), "选择页不应显示编辑器启动遮罩");
});

test("编辑器顶栏提供返回工程选择页入口，启动时按 ?project= 恢复选中工程", () => {
  const html = source("static/index.html");
  assert.ok(html.includes('id="btnProjectHome"'));
  assert.ok(html.includes('href="/projects"'));
  const app = source("static/js/app.js");
  assert.ok(app.includes('new URLSearchParams(window.location.search).get("project")'));
  assert.ok(app.includes("await api.activateProject(requestedProject)"));
  assert.ok(app.includes("await syncProject()"));
});

test("最近工程按后端返回顺序去重，并过滤已删除工程", () => {
  const projects = [
    { id: 1, name: "A", created_at: "2026-12-20 10:00:00" },
    { id: 2, name: "B", created_at: "2026-12-21 11:30:00" },
    { id: 3, name: "C", created_at: "" },
  ];
  const recent = resolveRecent(
    [{ id: 2 }, { id: 99 }, { id: 2 }, { id: 1 }],
    projects,
  );
  assert.deepEqual(recent.map((item) => item.id), [2, 1]);
  assert.equal(projectIndex(projects).get(3).name, "C");
  assert.deepEqual(resolveRecent([], projects), []);
});

test("创建时间格式化与编辑器跳转地址", () => {
  assert.equal(formatCreatedAt("2026-12-21 11:30:00"), "2026-12-21 11:30");
  assert.equal(formatCreatedAt(""), "");
  assert.equal(formatCreatedAt("not-a-date"), "");
  assert.equal(editorUrl(12), "/editor?project=12");
});
