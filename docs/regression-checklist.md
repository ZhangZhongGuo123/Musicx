# 回归检查清单

结果来自本次实际执行；未跑的项目标注“未验证”，不填虚假勾选。

| # | 场景 | 步骤 | 预期 | 验证方式 | 结果 |
|---|------|------|------|----------|------|
| 1 | 低缩放跟随 | `pxPerSec=2`、`dpr=2`，连续推进 40 帧 | `viewOrigin` 无台阶、每帧步长恒定 | `node --test tests/bugfix_regression_test.mjs` | 通过 |
| 2 | 歌词轨点击 | 歌词轨内 y=40；时间尺 y=10；音频轨 y=120 | 前者不 seek，后两者允许 seek | `node --test tests/bugfix_regression_test.mjs` | 通过 |
| 3 | 首次配置滚动 | 800×600 视口打开 `/static/setup.html`，滚到底 | `scrollTop + clientHeight ≈ scrollHeight` | 样式级联断言 + 无头 Chrome 实测 | 通过：`body overflow-y=auto`，`scrollHeight=788`、`clientHeight=600`，`scrollTo` 后 `scrollY=188`（正好到底） |
| 4 | 监听变速文案 | 检查播放器注释、速度下拉框、状态栏、README | 无“preservesPitch 默认 true / 变速不变调”承诺；说明导出链路不受影响 | `node --test tests/bugfix_regression_test.mjs` | 通过 |

## 本次实际执行结果

- `node --test tests/player_rate_test.mjs tests/frontend_modules_test.mjs tests/bugfix_regression_test.mjs`：84 个测试，84 通过，0 失败。
- 无头 Chrome 800×600 打开 `/static/setup.html`：`body` 的 `overflow-y` 为 `auto`；`scrollHeight=788`、`clientHeight=600`，滚动后 `scrollY=188`，正好到底。
- `python -m unittest discover -s tests`（仓库根目录）：187 个测试，1 个失败、7 个错误、2 个跳过；失败示例为 `test_bilibili.BilibiliAuthTest.test_qr_generate_and_poll_success`。本次没有改动任何 Python 文件、导出链路或配置格式，这些失败属于仓库现状，不作为本次验收依据。

## 第二轮：极大缩放 / 波形加载 / 大文件上传 / 工程选择页

| # | 场景 | 步骤 | 预期 | 验证方式 | 结果 |
|---|------|------|------|----------|------|
| 5 | 极大缩放歌词块可见 | `pxPerSec=2_000_000`、`viewOrigin=11.5`，句子 10s 起持续 4s | 歌词文字与裁剪矩形绘制；`hitTest` 命中该句 | `node --test tests/bugfix_regression_test.mjs` | 通过 |
| 6 | 采样级缩放波形不空白 | `pxPerSec=2_000_000`，仅缓存金字塔块、无采样窗口 | 发起 PCM 预取；用缓存金字塔波形填满 800px，不画虚线；窗口到位后切采样级细节 | `node --test tests/bugfix_regression_test.mjs` | 通过 |
| 7 | 大文件上传与 413 提示 | 超过 `MAX_CONTENT_LENGTH` 的直传；16 MiB 分片重传、取消、拼接登记 | 返回中文 413 JSON；分片可重传/取消；拼接后字节与源文件完全一致 | `python -m unittest discover -s tests -p test_chunked_upload.py -v` | 通过：5 项全部通过 |

| 8 | 工程选择页与空状态 | `/` 重定向 `/projects`；新建/打开/最近工程；无工程与无最近记录；`/editor?project=` 恢复 | 列表与空状态正确，进入编辑器后加载选中工程，顶栏可返回 | `tests/test_project_picker.py` + `tests/project_picker_test.mjs` + 无头 Chrome 实测 | 通过 |
| 9 | 现有 E2E 外观冒烟 | `node tests/e2e/appearance_smoke.mjs` | 全部 409 项通过 | 无头 Chrome / CDP | 未通过：406 通过、3 失败，均源于 `track-follow` 并发 `PATCH /api/tracks/<id>` 出现一次 500（第 3/4 轨未上色），连带 2 项网络/console 错误；单独用 4 线程并发 PATCH 5 轮未复现，判定为偶发，待后续排查 |

## 第二轮实际执行结果

- `node --test tests/bugfix_regression_test.mjs tests/project_picker_test.mjs tests/player_rate_test.mjs tests/frontend_modules_test.mjs`：91 个测试，91 通过，0 失败。
- `python -m unittest discover -s tests -p test_chunked_upload.py -v`（仓库根目录，`D:\anaconda3\python.exe`）：5 个测试，5 通过，0 失败（其中 1 项依赖 ffmpeg 的端到端拼接测试实际执行，未跳过）。
- `python -m unittest discover -s tests -p test_project_picker.py -v`：6 个测试，6 通过，0 失败。
- `test_api.py`（隔离本机 site-packages 同名 `tests` 包后）：44 个测试，44 通过，0 失败。
- `python -m unittest discover -s tests`：208 个测试，1 失败、7 错误、2 跳过；失败/错误均为本机环境现状（`site-packages/tests` 抢占导入与 B 站二维码用例），与本次改动无直接关联；CI 干净环境未见同类问题。
- 无头 Chrome 工程选择页实测：`/` → `/projects` → 新建「浏览器测试工程」→ `/editor?project=2`（下拉选中该工程）→ 顶栏返回 `/projects`（最近工程首位含该工程）→ 点击最近工程回到编辑器；控制台/网络错误 0 条。

## 第三轮：播放头跟随 + 低缩放波形抖动（补齐 `b986e6e`）

| # | 场景 | 步骤 | 预期 | 验证方式 | 结果 |
|---|------|------|------|----------|------|
| 10 | 低缩放跟随波形不抖 | 4 级金字塔素材（300s×48000Hz，buckets 16/128/1024/8192），`pxPerSec` 取 2/10/60/240，原点每帧 +0.003s 连续 60 帧 | 同一内容列（按 `origin + x/pxPerSec` 识别）的 `tops` 逐位相等，不随帧跳变 | `node --test tests/bugfix_regression_test.mjs`（bug 3 用例） | 通过：7/7，同内容列 `tops` 全等 |
| 11 | 修复后视口覆盖无空白 | 同上素材与缩放，检查每帧 `fillColumns` 的列数 × 列宽 | 覆盖整段可见宽度，无空白列 | 同用例断言 + 探针 | 通过：`pxPerSec=2` 列宽 1.02 列数 586 覆盖 [-1.0, 599.1]；10/60/240 同理覆盖 [0, 800] 附近 |
| 12 | E2E 外观冒烟无回归 | `node tests/e2e/appearance_smoke.mjs` | 全部通过 | 无头 Chrome / CDP | 通过：分组 14、通过 431、失败 0、跳过 0（耗时 85.9s） |

## 第三轮实际执行结果

- `node --test tests/bugfix_regression_test.mjs tests/frontend_modules_test.mjs tests/player_rate_test.mjs tests/time_stretch_test.mjs tests/project_picker_test.mjs`：94 个测试，94 通过，0 失败。
- 抖动探针（临时脚本，已删）：修复前 `pxPerSec=2/10/60/240` 下同列 top 逐帧变化 21/300、112/300、230/300、283/300，最大跳变 29.48px、9.24px、7.40px、6.79px；修复后四档缩放同内容列一致率 100%，最大变化 0.000px。
- E2E：`PYTHON=C:/Python315/python.exe CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" node tests/e2e/appearance_smoke.mjs` → 431 通过 / 0 失败，控制台与网络错误 0 条（第 9 项记录的偶发 500 本轮未复现）。

## 第四轮：GitHub Pages 浏览器试用版

| # | 场景 | 步骤 | 预期 | 验证方式 | 结果 |
|---|------|------|------|----------|------|
| 13 | Pages 静态资源与入口 | 构建 `pages/` 后打开 `index.html` | 垫片加载、提示条存在、启动页消失、无失败请求 | `node tests/e2e/pages_smoke.mjs` | 通过：28/28 |
| 14 | 浏览器本地音频链路 | 上传 WAV、读取金字塔级与采样窗口、创建片段、回读文件、撤销重做 | 与后端同格式（base_bucket=16，交错 int16）、时长正确、WAV 导出可用 | 同上 | 通过 |
| 15 | 真实 UI 导入与波形绘制 | CDP `DOM.setFileInputFiles` 触发 `#fileInput` change | 自动建片段、状态栏「已导入」、时间线画布绘制波形 | 同上 | 通过 |
| 16 | 工程选择页跳转 | 打开 `projects.html` 点新建工程 | 相对路径跳到 `index.html?project=<id>`，编辑器正常加载 | 同上 | 通过 |
| 17 | Pages 波形金字塔级数 | 上传 2s WAV，检查 `/wave` 元数据每级 bucket/count | 与 `waveform_cache.py` 同算法（每级交错后按 16 值聚合、bucket×8，不是每级跨 64 倍） | 同上 | 通过：29/29，中英文双环境 |

## 第四轮实际执行结果

- `python tools/build_pages.py`：生成 `pages/` 99 项（含 `pages/static/` 相对路径重写、`tools/pages-shim.js` 与操作定义注入）。
- `CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" node tests/e2e/pages_smoke.mjs`：28 项全部通过，控制台/异常/失败请求 0 条。
- `PYTHON=C:/Python315/python.exe CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" node tests/e2e/appearance_smoke.mjs`：431 通过 / 0 失败，主应用无回归。
