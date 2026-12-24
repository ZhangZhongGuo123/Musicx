# Musicx 架构与迁移边界

Musicx 仍以 `app.py` 作为应用装配入口、`static/js/app.js` 作为工作区入口，但新增功能不再直接堆进两个入口文件。

## 后端

`musicx/web/` 保存已经迁出的 HTTP 领域模块：

- `projects.py`：项目、撤销/重做、标记与项目渲染状态
- `assets.py`：素材上传、文件读取、波形、频谱与素材删除
- `editing.py`：片段创建、移动、切割、粘合，以及轨道 CRUD、复制、移动与层级维护
- `lyrics.py`：歌词持久化、导入解析和格式导出
- `ai_tasks.py`：分离、人声再拆分、再平衡、任务轮询与 AI 功能入口
- `processing.py`：效果处理、自动机架、响度匹配、频谱修复、批量处理与效果收藏
- `analysis.py`：频率分析、采样读取/编辑、BPM 检测与片段诊断
- `imports.py`：B 站登录/退出与链接导入入口
- `tools.py`：Setup、工具检测、模型目录、模型下载与存储清理
- `exports.py`：音频导出任务与成品下载
- `runtime.py`：路由模块到 `app.py` 的延迟绑定代理

`runtime.py` 的存在是为了兼容现有启动方式与测试补丁。路由在请求发生时读取 `app` 模块中的当前配置、路径和查询函数，因此测试把 `musicx.DB_PATH` 或 `musicx.query_one` 临时替换后，Blueprint 仍会使用替换值。

大工程的流式播放由 `musicx/audio/pcm_slice.py` 与 `assets.py` 的 `/api/assets/<id>/pcm` 提供：WAV（含 fact / PEAK 块）按帧号直接 seek 读取并转小端 float32，非 WAV 或采样率不一致时回退 FFmpeg 窗口解码，单次上限 30 秒。前端 `player.js` 只在可发声轨道解码后总字节超预算时进入流式模式，按 4 秒窗排程并保留逐轨音频链（EQ 只把启用频段的 Biquad 接进图）；非 1× 监听速度同样用 WSOLA 拉伸（`time-stretch-worker.js` 线程池并行处理每个窗口，失败回退主线程），以 `playbackRate = 1` 播放保持音高。历史分离记录的分轨名修复在 `separation.repair_stem_metadata()`，由 `init_db()` 幂等执行。

`musicx/background/` 保存后台 worker，不承担 HTTP 路由：

- `install.py`：Demucs、UVR6、PyMSS、FFmpeg 与可选工具的安装流程和环境准备
- `features.py`：AI 降噪、参考母带、歌词识别、音乐分析、链接导入及功能任务生命周期

后台模块同样通过 `runtime` 延迟读取 `app.py` 中的路径、锁、任务表和查询函数，因此测试对入口模块的临时替换仍然生效。`app.py` 只保留安装状态与环境摘要等装配逻辑，并重导出所有后台函数对象以维持兼容。

存储扫描与清理集中在 `musicx/core/storage.py`。模块通过 `configure(...)` 延迟读取实际素材目录、缓存目录、派生目录和数据库查询函数，`app.py` 只进行装配并导出 `scan_storage` / `cleanup_storage`，因此测试替换目录或查询补丁后仍会观察新值。

工具检测、FFmpeg 状态缓存、首次配置状态和环境摘要集中在 `musicx/tools/status.py`。该模块同样通过 `configure(...)` 延迟读取可执行文件路径、引擎探测、GPU 检测、模型目录及数据库查询函数；`app.py` 对这些函数保持同一对象的兼容重导出，路由请求发生时仍能看到测试或旧扩展对入口补丁点的替换。

新增后端功能应遵循以下顺序：

1. 优先把纯业务逻辑放入 `musicx/audio`、`musicx/core`、`musicx/features` 或对应领域包。频谱缓存是典型例子：尺寸换算、FFmpeg 命令与后台预热状态机都在 `musicx/features/spectra.py`，路由只传入运行时路径与 FFmpeg 可执行文件；素材上传后的预热与按需生成共用同一份实现和锁。
2. 只有 HTTP 校验和响应编排留在 `musicx/web/*.py`。
3. 新路由通过 Blueprint 注册到 `app.app`，不继续增加 `app.py` 中的路由定义。
4. 后台任务在启动参数中固定 `project_id`，不要在任务结束时读取全局当前项目。

`app.py` 目前只保留健康检查路由，以及应用初始化、历史钩子、模块装配和兼容重导出。后续迁移后台 worker 时必须继续从 `app.py` 重导出同一函数对象，因为现有测试会检查任务参数中的对象身份。新增状态查询、后台任务或路由仍应通过 `runtime` 访问模块级配置和补丁点。

## 前端

`static/js/` 已拆出以下无界面基础设施：

- `app-state.js`：统一的初始应用状态和展示常量
- `project-context.js`：项目加载代次、激活、新建和删除后的上下文切换
- `task-runner.js`：后台任务轮询与终态处理
- `rack-session.js`：效果机架防抖、revision、过期响应丢弃
- `asset-panel.js`：素材库及再平衡分组的 HTML 编排
- `track-model.js`：轨道父子关系、子树、折叠可见性和本地持久化
- `track-panel.js`：歌词轨与音频轨轨道头的标记生成
- `lyrics-model.js`：歌词标准化、默认轨、结束时间与持续时长计算
- `separation-model.js`：分离引擎标准化、模型目录去重合并、模型分组与下载状态判断
- `timeline-math.js`：时间码、小节/拍、采样点、吸附和项目时长计算
- `track-eq.js`：轨道 EQ 响应曲线、指针映射和浮动均衡器交互控制器
- `mixer-panel.js`：混音轨筛选、推子面板生成、精确音量编辑、静音/独奏、电平表和重置交互
- `theme.js`：主题色预设与派生变量（含 `--accent-text` 可读文字色）、桌面歌词预览样式归一化、界面偏好、轨道色板、外观方案与导入导出、localStorage 持久化和启动时应用；同时被 `app.js`、`timeline.js`、`track-eq.js` 与 Setup/工具页引用
- `appearance.js`：顶栏“外观”弹窗的 DOM 控制、实时预览、方案/导入导出、焦点陷阱与方向键；浮窗位置/锁定/歌词轨等运行时状态由 `app.js` 通过回调承接

外观相关静态资源按职责拆分为 `theme.css`（默认主题变量，必须最先加载）、`theme-boot.js`（首屏在绘制前写入已保存的主题色派生变量含 `--accent-text` 与界面偏好，避免闪烁；与 `theme.js` 共用同一套可读文字色算法并有对照测试）、`appearance.css`（弹窗与歌词浮窗 v2 样式）、`ui-prefs.css`（紧凑密度、减少动效、901–1100 窄屏“更多”入口，最后加载）和 `theme.js`（完整主题逻辑）。`app.js` 仍负责通知画布重绘、浮窗拖动/位置/锁定/边界夹取、轨道配色跟随与快捷键；`timeline.js`、`track-eq.js` 与 `setup.js` 通过 `theme.js` 的 helper 或 `--accent*` 变量取色，不各自维护主题状态。桌面歌词预览的样式变量以 `--lp-*` 写在浮窗和弹窗预览元素上；位置、可见性、锁定与预览歌词轨继续由原有的 `musicx.lyricsPreview` 记忆（新增字段向后兼容旧数据）。主题化范围、存储键与边界见 [APPEARANCE.md](APPEARANCE.md)。

`app.js` 继续保留 DOM 事件绑定和尚未迁出的面板。新增面板应把数据转换与 HTML 生成放到独立模块，通过参数接收 `state`、DOM 节点和小型格式化函数，避免模块反向引用 `app.js` 全局变量。

项目切换和机架响应都必须保留代次保护：旧请求可以完成，但不能覆盖较新的项目或效果参数。轨道模型、轨道头、时间换算、EQ 模型与混音面板不反向依赖 `app.js`，由 `tests/frontend_modules_test.mjs` 直接测试。相关行为（含主题/外观纯逻辑）集中在该文件中覆盖；交互 bug 回归（低缩放跟随、歌词轨点击、Setup 滚动、监听变调文案）在 `tests/bugfix_regression_test.mjs`；外观弹窗的浏览器级回归由 `tests/e2e/appearance_smoke.mjs` 覆盖。

## 验证

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
node --test tests/player_rate_test.mjs tests/frontend_modules_test.mjs tests/bugfix_regression_test.mjs
node tests/e2e/appearance_smoke.mjs
```

CI 还包含 ruff lint；E2E 通过 Node 24 内置 WebSocket/fetch 直连 headless Chrome，不引入 npm 依赖；完整任务见 `.github/workflows/ci.yml`。
