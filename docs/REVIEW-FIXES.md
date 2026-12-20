# 审查遗留项修复记录（2026-12-20）

针对上一轮审查留下的低风险项做最小侵入修复；沿用现有 Flask + SQLite + 原生 ES Module 结构，未引入新依赖，未改动 `data/` 与 `static/`（`static/` 由主题功能单独负责）。

## 1. 全新克隆的测试夹具

问题：全新克隆没有 `data/musicx.db` 素材时，`tests/test_api.py` 的 `ApiCase.setUp` 要求存在 `duration >= 6` 的素材；`tests/test_core.py` 的 `DatabaseTest.setUp` 直接取 `assets` 第一行。空库下会直接 `assertIsNotNone` 失败 / `TypeError`，接口层与数据库层用例大面积失败。

修复：

- 新增 `tests/fixtures.py`：
  - 用标准库 `wave` 在系统临时目录生成一段 8 秒、48 kHz、双声道、16-bit 的 440 Hz 正弦波，不依赖 FFmpeg，不写入项目 `data/`，进程退出时自动清理。
  - `insert_fixture_asset(db_path, project_id)` 按 `assets` 真实结构登记：`duration=8.0`、`sample_rate=48000`、`channels=2`、`codec=pcm_s16le`、`bitrate=1536000`、`size` 取实际文件大小；`play_path` 留空，与真实 WAV 导入结果一致（`/api/assets/<id>/file` 会回退到 `path`）。
- `ApiCase.setUp`：找不到时长 ≥ 6 秒且文件真实存在的素材时，把夹具直接登记到当前测试项目；否则保持原来的复制逻辑。
- `DatabaseTest.setUp`：`assets` 为空时登记夹具到测试项目，后续 `build_render` 用例照常运行。
- 新增 `tests/test_fixtures.py`：验证 WAV 可被 `wave` 读取、时长正确、非静音、不在 `data/` 下，以及登记记录字段符合 `assets` 约定。

夹具只从“空素材库”兜底，不覆盖已有素材；`data/musicx.db` 只作为临时副本的源，不会被测试写入。

## 2. 缺失导入与未使用导入

- `tests/test_track_hierarchy.py` 补 `import unittest`（`unittest.main()` 之前会 `NameError`）。
- 同时移除该文件未使用的 `from unittest.mock import patch`。

## 3. Cookie / 登录态文件权限

- `musicx/features/bilibili.py` 新增 `_write_private_text`：POSIX 下用 `0600` 创建文件，写入后再 `chmod 0600` 收紧已存在文件的权限；Windows 上跳过 chmod（ACL 由用户目录继承）。
- `save_auth`、`logout`（退出墓碑）与 `write_cookie_file` 统一走该写入函数。
- `tests/test_bilibili.py` 增加两个 POSIX 权限断言（含“已存在的 0644 文件会被收紧”场景），Windows 上 `skipUnless(os.name == "posix")`。

## 4. pyflakes 清理

- `musicx/web/exports.py`：删除未使用的局部变量 `spec`。
- `musicx/launcher.py`：去掉无占位符的 f-string 前缀。
- `musicx/features/runners/denoise.py`：重组 `_patch_torchaudio_backend`，去掉重复 `import torchaudio` 与重复的 `AudioMetaData` 定义；仍保留“torchaudio.backend.common 不存在时注入占位模块”的行为。

涉及文件 `python -m pyflakes` 无告警。

## 5. 可选依赖缺失时的测试行为

- **yt-dlp**：定位到失败并非 `tests/test_bilibili.py`，而是 `tests/test_bilibili_api.py` 两个 `/api/assets/from-url` 用例未固定 `downloader.status()`；无 yt-dlp 时路由返回 400。现改为在这两个“链接规整与任务派发”用例里 patch 可用状态；`test_from_url_requires_ytdlp` 继续验证工具缺失时的报错路径。`tests/test_bilibili.py` 不依赖 yt-dlp。
- **FFmpeg / ffprobe**：`tests/fixtures.py` 提供 `ffmpeg_available()`；`AssetApiTest.test_upload_registers_asset` 与 `VideoImportTest` 在缺少 ffmpeg/ffprobe 时 `skipUnless`，`_make_video` 额外捕获 `OSError` 并在生成失败（如缺 `libx264`）时 `skipTest`。
- `tests/test_sample_stream.py` 原本就按 `shutil.which("ffmpeg")` 跳过；纯逻辑测试不依赖这些工具。
- 跨平台：`tests/test_tool_status.py` 的 `setup_environment` 期望路径改为 `str(Path("C:/app"))` 形式，避免在 ubuntu 上因路径分隔符差异失败（Windows 结果不变）。
- 跨平台：`tests/test_pymss.py` 原来用 `/m/pymss` 模拟模型目录，而下载命令与 provider.plan 会对其执行 `mkdir`；Linux runner 上 `/m` 不可写导致 2 个 ERROR。现改用 `tempfile.TemporaryDirectory()` 生成可写目录，并补充“目录已创建/缺失运行环境时不创建”的断言。

## 6. CI

新增 `.github/workflows/ci.yml`：

- Python 3.11 / 3.12（`ubuntu-latest`）：apt 安装 `ffmpeg`（运行 `ffmpeg -version` / `ffprobe -version` 检查）→ `pip install -r requirements.txt` → `python -m unittest discover -s tests -v`。
- Node 20：`node --test tests/player_rate_test.mjs tests/frontend_modules_test.mjs`。

首次推送后的 GitHub Actions 实跑（run `50638387992`）：**Node 20 通过**；Python 3.11 / 3.12 各失败 2 项，均为 `tests/test_pymss.py` 的 `/m` 模拟目录在 Linux 上 `mkdir` 无权限（`PermissionError: '/m'`），与业务代码无关。已把该测试改用临时目录（见第 5 节）；修复提交 `fc9ee86` 的复跑（run `50639277521`）中，**Python 3.11、Python 3.12、Node 20 三个 job 全部通过**。

## 验证记录（本机 Windows + 空库克隆副本）

环境：Python 3.12.14、FFmpeg 5.1.3（OBS 构建，无 `libx264`）、系统无 `.venv-tools` 的克隆副本。

| 场景 | 命令 | 结果 |
|---|---|---|
| 真实仓库完整测试 | `python -m unittest discover -s tests` | 258 项，OK；4 跳过（2 个视频用例缺 `libx264`，2 个 POSIX 权限用例） |
| 空库克隆副本（无 `data/` 历史素材） | 同上（复制 `app.py`、`musicx/`、`tests/`、`static/` 到临时目录并清空 `data/`） | 258 项，OK；4 跳过，与真实仓库一致 |
| 无 yt-dlp 场景 | 空库副本中确认 `downloader.status(force=True)["available"] is False`、无 `.venv-tools` 后跑 `tests.test_bilibili tests.test_bilibili_api` | 24 项，OK；2 个 POSIX 权限用例跳过 |
| 无 ffmpeg 场景 | 空库副本中把 `PATH` 限制为不含 ffmpeg 的目录后跑完整测试 | 258 项，OK；9 跳过（视频 3、上传 1、采样点流式 3、POSIX 权限 2；相对有 ffmpeg 时净增 5，原可运行的上传与采样点用例也按预期跳过） |
| Node 测试 | `node --test tests/player_rate_test.mjs tests/frontend_modules_test.mjs` | 63 项全部通过（本机 Node v24；CI 固定 Node 20）：既有 35 项 + 主题色与桌面歌词预览样式 28 项 |
| pyflakes | 对涉及文件运行 `python -m pyflakes` | 无告警 |

说明与假设：

- 本机无法启动 ubuntu 运行器；跨平台问题以 GitHub Actions 实跑结果为准（首次实跑暴露的 `test_pymss` 路径问题已修复）。`test_tool_status.py` 的路径断言已按平台构造，`libx264` 视频用例在缺编码器时会跳过，其余用例已按 Linux 行为逐项核对（路径分隔符、POSIX 权限测试会实际执行）。
- `ubuntu-latest` 的 apt `ffmpeg` 通常带 `libx264`，此时视频用例会实际执行；若 runner 的 FFmpeg 不含 `libx264`，会按设计跳过而不是失败。
- 主题色与桌面歌词预览样式功能及对应 Node 测试已随本轮一并合入（`static/js/theme.js`、`theme-boot.js`、`appearance.js`、`static/css/theme.css`、`appearance.css` 及 `tests/frontend_modules_test.mjs` 新增 28 项），README 的外观章节与最终实现一致；Node 最终计数为 63 项。`static/` 的改动由 lead 负责，本文件只记录审查遗留项。
