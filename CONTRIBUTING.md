# 贡献指南

感谢参与 Musicx。项目是本地运行的 Flask + SQLite + 原生 ES Module 前端，没有 npm 构建步骤；改动请尽量保持这一结构，不要引入前端打包器或重写为 SPA 框架。

## 提交前

1. 装好依赖：`pip install -r requirements.txt`（开发测试还需要 FFmpeg，可选部分需要 UVR6/Demucs/PyMSS）。
2. 跑完整测试：

   ```powershell
   .\.venv\Scripts\python.exe -m unittest discover -s tests -v
   node --test tests/player_rate_test.mjs tests/frontend_modules_test.mjs tests/bugfix_regression_test.mjs
   ```

3. 改了界面/外观/布局时，额外跑浏览器冒烟（会自动起临时服务与 headless Chrome，不写真实 `data/`）：

   ```powershell
   node tests/e2e/appearance_smoke.mjs
   ```

4. `git diff --check` 不应有空白错误；Python 侧 `ruff check .` 应通过（规则见 `ruff.toml`）。

## 代码约定

- 后端按领域拆 Blueprint：`musicx/web/`；纯逻辑放 `musicx/core/`、`musicx/features/`、`musicx/engines/`，避免把业务逻辑塞进路由函数。
- 前端 `static/js/app.js` 保留 DOM 事件绑定；可复用的数据转换/HTML 生成请拆到独立 ES Module，通过参数接收 `state` 与 DOM 节点，不要反向引用 `app.js` 全局变量。
- 主题色只用 `--accent*` 变量或 `theme.js` 的 helper；文字强调用 `--accent-text`，不要写死颜色。
- 新增测试优先放纯函数单测；需要浏览器行为的放 `tests/e2e/`。
- 中文文案与注释保持现有风格；不要提交真实 `data/`、模型权重、个人路径或凭据。

## 提交与 PR

- 提交信息说明“改了什么 + 为什么”，功能、修复、文档尽量分开。
- PR 描述请包含：关联 issue、根因、修复方式、验证命令与结果、影响范围。
- 不要为了通过测试放宽断言；失败用例应修复实现或明确标注跳过原因。

## 关于 AI 与协作

本仓库允许使用 AI 辅助编码与多人协作；提交作者与实际贡献请在 PR/提交说明中如实标注，不要改写他人提交的作者信息。
