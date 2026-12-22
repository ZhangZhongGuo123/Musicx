## 变更说明

<!-- 这个 PR 改了什么、为什么改 -->

## 关联 issue

<!-- Closes #xxx；没有就写“无” -->

## 根因 / 设计取舍

<!-- 修 bug 写根因；新功能写为什么这样设计 -->

## 验证

- [ ] `python -m unittest discover -s tests -v`
- [ ] `node --test tests/player_rate_test.mjs tests/frontend_modules_test.mjs tests/bugfix_regression_test.mjs`
- [ ] 界面/布局改动：`node tests/e2e/appearance_smoke.mjs`
- [ ] `ruff check .` / `git diff --check`

实际结果：

## 影响范围与风险

<!-- 是否影响工程数据、导出链路、配置格式；有哪些已知限制 -->
