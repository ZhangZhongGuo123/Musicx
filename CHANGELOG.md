# Changelog

本项目的重要变更记录。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [Unreleased]

### Added

- 频谱图后台预热：素材上传成功后由后台线程按时间线同一尺寸（60px/秒、1024–8192、256 对齐、高 512）生成 `data/spectra/` 缓存，切到频谱视图时通常直接命中，不再等首次 FFmpeg 渲染。
- 频谱请求偶发失败（FFmpeg 超时/占用）时前端自动重试一次，避免一次失败后永久显示“频谱不可用”。
- 一键启动与容器部署：新增 `start.sh`（Linux/macOS，与 `start.bat` 行为一致）、`Dockerfile`、`docker-compose.yml`、`.dockerignore` 与 `.env.example`；容器只监听 127.0.0.1 映射并要求 12 位以上访问密码，数据持久化到命名卷；CI 增加 Docker 构建 + 容器 `/api/health` 冒烟任务。

### Fixed

- 频谱尺寸换算抽到前后端共用的纯函数（`musicx/features/spectra.py` 与 `timeline.js` 的 `spectrumPreviewSize`），并补了一致性测试。

## [1.1.0] - 2026-12-22

本轮聚焦“外观个性化 + 工程质量 + 交互打磨”，不改变工程数据格式与导出链路。

### Added

- **主题色**：顶栏“外观”入口提供 9 个预设与自定义 `#RRGGBB` / `#RGB`；主题色覆盖界面强调色、播放头/选区/循环区、EQ 曲线、频谱/分析图与 Setup/工具页。深色自定义色会为文字强调自动生成可读的 `--accent-text`（与深色面板对比度 ≥ 4.5），主按钮文字自动选深墨/白色。
- **桌面歌词预览 v2**：5 个样式预设，以及字号、浮窗宽度（220–560px）、对齐、加粗、显示下一句、显示标题栏、当前句/下一句/背景颜色、背景不透明度；位置快捷定位、锁定位置、预览歌词轨（当前/原文/翻译/音译/自定义）；隐藏标题栏后整窗可拖；切换淡入动画；边界自动夹取与对比度提示。
- **外观方案**：6 个内置方案一键应用；最多 12 个“我的方案”，可保存/应用/删除；导入导出 `musicx-appearance.json`（严格校验 `app` / 版本 / 主题色 / 歌词样式）。
- **界面偏好**：舒适/紧凑密度（只压缩 chrome，不改轨道高度与画布几何）、减少动效（未设置时跟随系统）、轨道配色跟随主题色（只覆盖默认/上次自动色，自定义色保留；同步前读取服务端颜色，外部 PATCH 也不被覆盖）。
- **窄屏与快捷操作**：901–1100px 顶栏入口收进“更多”菜单、右侧检查器自动收起；`Ctrl+,` 打开外观、`Ctrl+Shift+L` 切换歌词浮窗、Esc 关闭弹窗并归还焦点、弹窗焦点陷阱与方向键。
- **工程质量**：零 npm 依赖的 CDP 浏览器冒烟（`tests/e2e/`，14 组 431 项断言）进入 CI；新增 ruff lint 任务；Actions 升级到 `checkout@v7` / `setup-python@v7` / `setup-node@v7`（Node 24 runtime）；新增 `CONTRIBUTING.md`、Issue/PR 模板、界面截图与贡献索引。
- **文档**：新增 `docs/APPEARANCE.md`（行为、存储键、主题化范围、窄屏边界）、`docs/CONTRIBUTIONS.md`（模块 → 提交索引）。

### Fixed

- 修复播放头跟随在低缩放下波形抖动：时间线原点改为浮点保存，像素对齐只在绘制阶段做。
- 修复点击歌词轨道导致播放头跳转：时间线 seek 统一经过歌词轨守卫，波形/时间尺 seek 不变。
- 修复首次启动配置界面无法向下滚动：`setup.html` 覆盖 `setup.css` 的 `body { overflow: hidden }`。
- 修正监听速度的错误描述：`AudioBufferSourceNode` 没有 `preservesPitch`，监听变速会改变音调；导出链路的 rubberband / `atempo` 不受影响。
- 修复上一轮审查遗留：测试夹具自建、可选依赖跳过、POSIX Cookie 权限、pyflakes 清理、Linux CI 模拟路径。

### Changed

- 监听变速的 UI/README 文案改为如实描述（画面与歌词仍同步，但监听会变调）。
- 主题色文字强调统一使用 `--accent-text`；轨道配色跟随主题时首色使用可读提亮版，避免深色自定义色导致波形不可见。

### Follow-up

- 监听变速保持音高（Web Audio 时间拉伸）尚未实现。
- 浅色主题、系统级桌面歌词壳、云同步不在当前范围。

## [1.0.0] - 2026-12-19

首个公开版本：多轨编辑、效果机架、AI 分离/修复、歌词工作流、混音导出、MIT 许可证与第三方声明。
