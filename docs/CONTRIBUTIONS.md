# 贡献说明与提交索引

本文按“功能模块 → 对应提交”整理 Musicx 的协作记录，方便评阅时从仓库历史快速定位实现与验证证据。统计截止 2026-12-22（`main` 分支）。

## 1. 贡献者与提交分布

| 贡献者 | 提交数 | 主要范围 |
|---|---|---|
| ZhangZhongGuo123 | 45 | 项目创建与主体功能：多轨编辑、歌词、效果机架、AI 分离/修复、运行时重构、版本发布 |
| Gungnir-6 | 7 | 外观个性化（主题色、桌面歌词预览、方案/导入导出）、测试与 CI 基建、审查整改与文档 |
| CasterZyyy | 4 | 交互 bug 修复（PR [#5](https://github.com/ZhangZhongGuo123/Musicx/pull/5)）：低缩放跟随抖动、歌词轨误 seek、首次配置页滚动、监听变速文案 |

> 提交作者以 `git log` 为准；`CasterZyyy` 的提交经 PR #5 由仓库所有者合并，GitHub 账号显示为 `casterkiku`。

## 2. 按模块索引提交

### 2.1 外观个性化（Gungnir-6）

| 提交 | 内容 |
|---|---|
| [`11adcca`](https://github.com/ZhangZhongGuo123/Musicx/commit/11adcca) | 新增主题色与桌面歌词预览样式自定义：`theme.js` / `theme-boot.js` / `appearance.js`、外观弹窗、9 个主题预设、5 个歌词预设、实时预览与持久化 |
| [`e2b5bfa`](https://github.com/ZhangZhongGuo123/Musicx/commit/e2b5bfa) | 外观 v2：可读文字强调色 `--accent-text`、歌词浮窗宽度/标题栏/位置/锁定/预览歌词轨、6 个内置方案与“我的方案”、导入导出、界面密度、减少动效、轨道配色跟随主题、901–1100px “更多”菜单与快捷键；配套零依赖 E2E、CI 四路任务、ruff lint、`docs/APPEARANCE.md` |
| [`1bb8557`](https://github.com/ZhangZhongGuo123/Musicx/commit/1bb8557) | 记录外观 v2 的 CI 实跑结果 |
| [`50bae14`](https://github.com/ZhangZhongGuo123/Musicx/commit/50bae14) | 同步 PR #5 后的测试计数、回归说明与外观 v2 变更记录 |

验证材料：[`docs/APPEARANCE.md`](APPEARANCE.md)、`tests/frontend_modules_test.mjs`（主题/外观纯逻辑）、`tests/e2e/appearance_smoke.mjs`（14 组 431 项浏览器断言）。

### 2.2 测试与 CI 基建（Gungnir-6）

| 提交 | 内容 |
|---|---|
| [`bda9639`](https://github.com/ZhangZhongGuo123/Musicx/commit/bda9639) | 修复审查遗留项：测试夹具（8 秒 WAV 自建）、可选依赖跳过、POSIX Cookie 权限、pyflakes 清理、新增 `.github/workflows/ci.yml` 与文档 |
| [`fc9ee86`](https://github.com/ZhangZhongGuo123/Musicx/commit/fc9ee86) | 修复 `test_pymss.py` 在 Linux CI 上的模拟路径问题 |
| [`5ecf24d`](https://github.com/ZhangZhongGuo123/Musicx/commit/5ecf24d) | 记录首轮 CI 实跑结果 |

验证材料：[`docs/REVIEW-FIXES.md`](REVIEW-FIXES.md)、[`docs/AUDIT-2026-12-18.md`](AUDIT-2026-12-18.md)。

### 2.3 交互 bug 修复（CasterZyyy，PR #5）

| 提交 | 内容 |
|---|---|
| [`b986e6e`](https://github.com/ZhangZhongGuo123/Musicx/commit/b986e6e) | 低缩放播放头跟随抖动：`viewOrigin` 改为浮点保存 |
| [`9bc2362`](https://github.com/ZhangZhongGuo123/Musicx/commit/9bc2362) | 歌词轨点击不再移动播放头（`canSeekAtY` / `seekFromTimeline`） |
| [`11dcf6d`](https://github.com/ZhangZhongGuo123/Musicx/commit/11dcf6d) | 首次配置页在小视口下可滚动 |
| [`2a565b9`](https://github.com/ZhangZhongGuo123/Musicx/commit/2a565b9) | 修正“监听变速不变调”的错误文案（Web Audio 监听会变调） |

验证材料：[`docs/bugfix-analysis.md`](bugfix-analysis.md)、[`docs/regression-checklist.md`](regression-checklist.md)、`tests/bugfix_regression_test.mjs`。

### 2.4 主体功能（ZhangZhongGuo123，摘要）

| 提交 | 内容 |
|---|---|
| [`79a2751`](https://github.com/ZhangZhongGuo123/Musicx/commit/79a2751) | 后端拆分为模块化分层（Blueprint / core / engines），修复撤销与素材一致性 |
| [`a6cb640`](https://github.com/ZhangZhongGuo123/Musicx/commit/a6cb640) | 迁移到 UVR6 并重构运行时，不再为每个模型复制 PyTorch |
| [`dcdbd99`](https://github.com/ZhangZhongGuo123/Musicx/commit/dcdbd99) | 效果机架改为自动应用；修复 PyMSS 下载链路；播放速度监听与界面整理 |
| [`3aba3d1`](https://github.com/ZhangZhongGuo123/Musicx/commit/3aba3d1) | 新用户引导与音频工作流完善 |
| [`8f7bf17`](https://github.com/ZhangZhongGuo123/Musicx/commit/8f7bf17) | 减少 PCM 波形缓存磁盘占用 |
| [`ceea16f`](https://github.com/ZhangZhongGuo123/Musicx/commit/ceea16f) | 播放中实时调节片段增益；机架应用后从实际播放位置续播 |

更早的歌词轨、采样级缩放、节拍器、BPM 探测等提交见 `git log --author=ZhangZhongGuo123`。

## 3. 复现验证

```powershell
# 后端
.\.venv\Scripts\python.exe -m unittest discover -s tests -v

# 前端纯逻辑 + 交互回归
node --test tests/player_rate_test.mjs tests/frontend_modules_test.mjs tests/bugfix_regression_test.mjs

# 浏览器 E2E（临时 DB + headless Chrome，不触碰真实 data/）
node tests/e2e/appearance_smoke.mjs
```

当前基线：Python 258 项（4 跳过）、Node 84 项、E2E 14 组 431 项；CI 四路（Python 3.11/3.12、Node 24、E2E、Lint）全绿。详见 [README](../README.md#开发与测试)。
