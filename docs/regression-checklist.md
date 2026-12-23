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

## 第二轮实际执行结果

- `node --test tests/bugfix_regression_test.mjs`：6 个测试，6 通过，0 失败。
- `python -m unittest discover -s tests -p test_chunked_upload.py -v`（仓库根目录，`D:\anaconda3\python.exe`）：5 个测试，5 通过，0 失败（其中 1 项依赖 ffmpeg 的端到端拼接测试实际执行，未跳过）。
