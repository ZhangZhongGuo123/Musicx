# Changelog

## [Unreleased]

### Added

- 外观 v2：9 个主题色预设与自定义色、深色自定义色自动生成可读强调色 `--accent-text`；桌面歌词预览支持宽度、隐藏标题栏、位置快捷定位、锁定、预览歌词轨与切换动效；6 个内置方案与“我的方案”保存/导入/导出；界面密度、减少动效、轨道配色跟随主题；901–1100px 顶栏“更多”菜单与 `Ctrl+,` / `Ctrl+Shift+L` 快捷键。
- 零 npm 依赖的 CDP 浏览器冒烟（`tests/e2e/`，14 组 431 项）进入 CI；新增 ruff lint 任务与 `docs/APPEARANCE.md`。

### Fixed

- 修复播放头跟随模式在低缩放下波形抖动的问题：时间线原点改为浮点保存，像素对齐只在绘制阶段做。
- 修复点击歌词轨道导致播放头跳转的问题：时间线 seek 统一经过歌词轨守卫，波形/时间尺 seek 保持不变。
- 修复首次启动配置界面无法向下滚动的问题：在 `setup.html` 中覆盖 `setup.css` 的 `body { overflow: hidden }`。
- 修正监听速度的错误描述：`AudioBufferSourceNode` 没有 `preservesPitch`，监听变速会改变音调；导出链路的 rubberband / `atempo` 不受影响。

### Docs

- 新增 `docs/bugfix-analysis.md`：四个问题的根因、修复与验证记录。
- 新增 `docs/regression-checklist.md`：回归检查清单与本次实际结果。
- 新增 `tests/bugfix_regression_test.mjs`：四个回归点的 `node --test` 用例。

### Follow-up

- 监听变速保持音高（Web Audio 时间拉伸）尚未实现，列为后续项。
