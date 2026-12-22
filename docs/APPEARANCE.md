# 外观与桌面歌词预览

本文记录“外观”功能的完整行为、存储结构、主题化范围与维护约定。面向使用者的简要说明见 [README](../README.md#外观与歌词预览样式)。

## 1. 能做什么

### 主题色
- 9 个预设：青蓝（默认）、蔚蓝、星紫、樱粉、玫红、落日橙、琥珀、薄荷、月白；也可用取色器或输入 `#RRGGBB` / `#RGB`。
- 主题色写入 `--accent` / `--accent-rgb`，并派生出 `--accent-bright`、`--accent-hover`、`--accent-ink`（强调色底上的文字色）、`--accent-text`（强调色作文字时的可读色）、`--accent-soft`、`--accent-line`。
- 预设本身足够亮，`--accent-text` 等于主题色；自定义的深色会按与 `--panel`（`#14181b`）的对比度自动向白色混合，直到 ≥ 4.5:1（例如 `#1d4ed8` → `#6587e4`），避免深色主题色导致标签/链接文字看不清。弹窗会说明“文字强调已自动提亮”。
- **跟随主题的部分**：顶栏/按钮/标签/滑块等强调色、时间线播放头/选区/循环区/拖放提示、轨道 EQ 曲线/频谱、频率分析图、缩放光标、启动动画，以及 Setup/工具页。
- **不跟随主题的部分**：轨道自身的颜色（仍是轨道头调色板，可用“轨道配色跟随主题色”统一）、歌词轨类型配色/分轨角色配色等数据色、图标 SVG 资源（按钮用 `currentColor` 遮罩，会自动跟随文字色）。

### 桌面歌词预览
浮窗样式：
- 5 个预设：经典、极简、霓虹、高对比、墨纸；
- 当前句/下一句字号（14–40 / 10–28 px）、浮窗宽度（220–560 px，默认 360）；
- 对齐（左/中/右）、加粗当前句、显示下一句、显示标题栏；
- 当前句颜色（自动 / 跟随主题色 / 自定义）、下一句颜色、背景颜色、背景不透明度；
- 浅色背景（如墨纸）叠在深色界面上时，不透明度下限自动抬到 94%，标题加深；对比度不足时面板给出提示；
- 当前句的 `currentColor=accent` + 深色底时保留主题色光晕（改字号/透明度变成自定义后也不会消失）。

浮窗行为：
- 位置快捷：底部居中 / 左下 / 右下 / 顶部居中 / 居中；
- “锁定位置”开启后不能在页面里拖动；关闭后可拖；
- 隐藏标题栏（`.lp-headless`）后整个浮窗都可拖动；关闭按钮隐藏，可用顶栏“预览”或 `Ctrl+Shift+L` 关闭；
- 预览歌词轨：跟随当前歌词轨 / 原文 / 翻译 / 音译 / 自定义轨；找不到对应轨时回退当前轨；
- 标题显示 `歌词预览 · 项目名 · 轨名`（项目/轨名缺失时省略）；
- 字号、宽度、窗口尺寸变化后自动把浮窗夹回视口；拖动时也受视口约束；
- 当前/下一句切换有 0.22s 淡入位移动画；`减少动效` 或系统 `prefers-reduced-motion` 下关闭。

### 外观方案与界面偏好
- 6 个内置方案：星夜霓虹、暖纸、经典工作室、极简黑白、高对比、薄荷清晨。内置方案只改主题色 + 歌词预览预设，不动界面密度、轨道配色与“我的方案”。
- “我的方案”：保存当前主题色、完整歌词样式、界面密度/减少动效、轨道跟随开关；最多 12 个；应用/删除即时生效。
- 导出/导入：`musicx-appearance.json`（当前外观的 `{app, version, accent, lyricsPreviewStyle, uiPrefs, trackFollow}`）；导入要求 `app: "Musicx"`、有效主题色、整数 `version`（缺省按 1，当前只支持 1）与对象形式的 `lyricsPreviewStyle`，非法文件给出错误提示。方案 id 自动生成/加载/保存时会去重，按 id 应用或删除不会误伤同名项。
- 界面密度：舒适 / 紧凑（只压缩顶栏、按钮、侧栏、检查器等 chrome；**不改 `--track-h`/`--ruler-h` 等画布几何**，避免轨道头与时间线错位）。
- 减少动效：开启后禁用 CSS 动画/过渡（`html[data-motion="reduce"]`）；未保存过偏好时跟随系统 `prefers-reduced-motion`。
- 轨道配色跟随主题色：开启后按当前主题色派生 6 色调色板并 PATCH 轨道 `color`；只更新“默认色（空/经典六色）或上次自动上色（`musicx.trackTheme.palette`）”的轨道，自己改过颜色的轨道保持不变；切主题时自动重算；关闭后保留当前颜色。调色板取“当前主题色 + 其余内置主题色按顺序补满 6 个”，不生成荧光色；自定义主题色不在预设时作为第 1 色，但若该自定义色过深（作轨道色/波形不可见）则第 1 色改用 `--accent-text` 同款可读提亮版。同步前会先读服务端当前轨道颜色，因此页面外/其他标签页 PATCH 过的自定义色也不会被本地旧状态覆盖；同步期间再次切主题会合并补跑，取消跟随后飞行中的同步不会把开关写回开启。

## 2. 入口与快捷键

- 顶栏主行右侧“外观”按钮（`#btnAppearance`）；`Ctrl+,` 打开。
- 桌面歌词浮窗：顶栏“预览”按钮（`#btnLyricsWindow`）或 `Ctrl+Shift+L` 切换。
- Esc：关闭外观弹窗（焦点归还“外观”按钮）；其他 `.modal` 弹窗（导出、项目属性、歌词、轨道、链接、登录、测速等）Esc 关闭；外观/输入弹窗各自处理。
- 外观弹窗内：Tab 焦点陷阱、主题色块方向键切换、`#themeHexInput` 完整 6 位即时生效/3 位简写失焦生效、`#schemeNameInput` 回车保存方案。
- 901–1100px 顶栏把“外观 / 工具与模型 / 导出”收进“更多”菜单（`#btnMore`）；该宽度下未显式设置过右侧面板偏好时检查器默认收起。1280、1600 宽保持原有全部入口。
  - 实测（最长项目名）：1024–1100 可完整放下；901–1000 仍可能需要横向滚动顶栏才能点“更多”；1101–约 1270 在最长项目名下也可能横向滚动（1190–1200 可放下），1272 起及 1280 可完整放下；常规项目名更宽松。这是顶栏信息量较大时的已知边界，未隐藏品牌/采样率等信息。

## 3. 存储结构（localStorage）

| 键 | 内容 | 说明 |
|---|---|---|
| `musicx.theme` | `{accent}` | 当前主题色 |
| `musicx.lyricsPreviewStyle` | 12 个字段：`preset,currentSize,nextSize,align,bold,showNext,currentColor,nextColor,background,opacity,width,showTitle` | 歌词浮窗样式；`currentColor` 可为 `auto`/`accent`/hex；`nextColor` 为 `auto`/hex |
| `musicx.lyricsPreview` | `{x,y,visible,locked,laneKind}` | 浮窗位置/可见性/锁定/预览歌词轨；兼容旧版只有 `x,y,visible` 的数据 |
| `musicx.uiPrefs` | `{density,reduceMotion}` | `density`: `comfortable`/`compact`；未保存时 `reduceMotion` 跟随系统 |
| `musicx.trackTheme` | `{enabled,palette}` | 轨道配色跟随主题；`palette` 是上次自动应用的 6 色 |
| `musicx.appearanceSchemes` | `[{id,name,accent,lyricsPreviewStyle,uiPrefs,trackFollow}]` | 我的方案，最多 12 个 |

“全部恢复默认”重置主题色、歌词样式、界面密度/减少动效、轨道跟随开关；**保留“我的方案”**，已上色的轨道颜色保留（只是关闭跟随）。

## 4. 模块与加载顺序

- `static/css/theme.css`：默认主题变量（`--accent*`、`--accent-text`）；必须最先加载。
- `static/css/appearance.css`：外观弹窗、歌词浮窗 v2、方案/界面偏好样式。
- `static/css/ui-prefs.css`：紧凑密度、减少动效、901–1100 “更多”入口、焦点可见性；最后加载。
- `static/js/theme-boot.js`：首屏同步读取 `musicx.theme`/`musicx.uiPrefs`，写入 `--accent`、`--accent-rgb`、`--accent-ink`、`html[data-density]`、`html[data-motion]`，避免刷新闪动。
- `static/js/theme.js`：纯逻辑 + 持久化 + 启动应用；无 document 的 Node 环境可安全 import。包含主题派生、颜色对比、歌词样式归一化/CSS 变量、UI 偏好、轨道色板、方案与导入导出。
- `static/js/appearance.js`：外观弹窗 DOM 控制、实时预览、方案/导入导出、焦点陷阱/方向键；浮窗位置/锁定/歌词轨的实际状态由 `app.js` 维护并通过回调传入。
- `static/js/app.js`：浮窗拖动/位置/锁定/lane/边界夹取/切换淡入、轨道跟随 PATCH、`Ctrl+,`/`Ctrl+Shift+L`、旧弹窗 Esc、窄屏“更多”菜单、右侧面板自动收起、主题变更重绘时间线/EQ/缩放光标。
- `static/js/timeline.js`、`track-eq.js`、`setup.js`：通过 `--accent*`、`accentColor()/accentRgba()` 取色，不各自维护主题状态。

## 5. 边界与取舍

- 当前只有 **深色界面**；浅色主题需要 surface token 化与画布配色，属于单独设计任务。
- 浮窗是浏览器页面内浮层，不是系统级置顶窗口；真正的“跨应用桌面置顶/点击穿透歌词”需要 Electron/Tauri 桌面壳。
- 外观设置是本地浏览器存储，不做跨设备同步。
- 紧凑密度不改轨道高度与画布几何；全局界面字号缩放未做（可用浏览器缩放）；歌词字号可单独调。紧凑只压缩界面 chrome，且“已拖动并保存的侧栏宽度”优先于紧凑默认的 240/280px（避免破坏拖拽记忆）；其余按钮/边距/顶栏高度照常压缩。
- 901–1100px 顶栏通过“更多”菜单收拢入口；901–1000 在最长项目名下仍可能横向滚动（见上），≤900px 沿用原有移动端换行布局。
- 减少动效的 CSS 只在 `html[data-motion="reduce"]` 下生效，不直接写 `@media (prefers-reduced-motion)`；系统偏好只在用户未保存过偏好时作为初始值，用户显式关闭后可恢复动效。JS 侧 Setup 背景波形同时尊重系统偏好与 `data-motion="reduce"`；启动页进度条/画布绘制属于功能性反馈，不做冻结。
- `theme-boot.js` 与 `theme.js` 各自维护一份极简的 `readableAccentText` 算法（首屏需要在模块加载前拿到 `--accent-text`），新增/修改规则时须同步并跑两者一致性测试。
- 自定义的极深主题色仍会作为按钮填充色（文字自动取深墨/白色）；文字强调用 `--accent-text` 提亮，极端深色可能仍偏保守。

## 6. 验证

- Node 纯逻辑单测：`node --test tests/player_rate_test.mjs tests/frontend_modules_test.mjs tests/bugfix_regression_test.mjs`（覆盖主题派生/对比度、歌词样式归一化与 `--lp-*`、UI 偏好、轨道色板、方案/导入导出、`theme-boot.js` 一致性，以及 4 项交互 bug 回归）。
- 浏览器冒烟（零依赖 CDP）：`node tests/e2e/appearance_smoke.mjs`，自动起临时服务/临时 DB 与 headless Chrome；CI 中独立 `e2e` job 执行。
- CI 另有 Python 3.11/3.12 全量 `unittest` 与 ruff lint；具体计数与 Actions 实跑结果见 [README](../README.md#开发与测试) 与 [REVIEW-FIXES](REVIEW-FIXES.md)。
