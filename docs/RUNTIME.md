# 运行时与虚拟环境规划（UVR6 版）

> 目标：模型升级到 UVR6，同时把"一个模型一个环境、torch 复制三份"这件事彻底解决。
> 本文记录的每个数字都是本机实测（2026-12-11）。

## 0. 一句话结论

**分类不是"按模型分环境"，而是"按谁自带运行时分层"。**
自带运行时的（UVR6）不建环境；不自带的（PyMSS / DeepFilterNet / Whisper）才建环境，
而且这些环境之间**共享物理字节**——torch 在磁盘上只存在一份，其它环境用硬链接指过去。
环境隔离保留，磁盘浪费归零。

## 1. 迁移前实测

| 环境 | 大小 | 内容 |
|---|---|---|
| `.venv` | 76 MB | Flask 宿主（Python 3.15） |
| `.venv-uvr` | 5.2 GB | audio-separator + torch 2.11.0+cu128 |
| `.venv-pymss` | 4.8 GB | PyMSS 2.5 + torch 2.11.0+cu128 |
| `.venv-denoise` | 4.4 GB | DeepFilterNet 0.5.6 + torch 2.11.0+cu128 |
| `.venv-whisper` | 2.3 GB | faster-whisper + ctranslate2 + nvidia 轮子 |
| `.venv-mastering` | 505 MB | matchering |
| `.venv-analysis` | 419 MB | librosa（matchering 也要它） |
| `.venv-fetch` | 40 MB | yt-dlp |
| **合计** | **17.7 GB** | 其中 **11.1 GB 是三份一模一样的 torch** |

关键发现：三个环境的 torch 版本**完全相同**（2.11.0+cu128）。
这不是版本冲突，是纯粹的重复字节——所以既不该"合并环境"（会撞 numpy 钉子），
也不该"忍着"。

## 2. 迁移后分层

```
L0 宿主          .venv                    Flask + numpy（不装任何 AI 包）
L1 外部整包      UVR6（UVR_CLI.exe）      自带 torch 2.11+cu128 / onnxruntime / ffmpeg
                                          → MDX / VR / Demucs v1-v4 / RoFormer / 集成模式
L2 需要 torch    .venv-denoise            DeepFilterNet（numpy<2 的钉子）
                 .venv-pymss              PyMSS（numpy 2.x）
                 ↑ 两者 torch 字节共享（硬链接）
L3 不需要 torch  .venv-tools              librosa + matchering + yt-dlp + soundfile
                 .venv-whisper            faster-whisper（ctranslate2，不是 torch）
```

### 为什么 L2 不合并成一个环境

- `deepfilternet 0.5.6` 写死 `numpy>=1.22,<2.0`；`PyMSS 2.5` / `librosa 1.0.1` 用的是 `numpy 2.5`
- 合并只能把 numpy 降到 1.26，PyMSS 侧随时可能在某个模型上炸
- 结论：**保留隔离，共享字节**。硬链接让"隔离"不再有磁盘代价

### 为什么 L3 能合并

`matchering 2.0.6` 本身依赖 librosa；`yt-dlp` 只有纯 Python。
三个环境合成 `.venv-tools` 后公共依赖（numpy / scipy / soundfile / numba / llvmlite）只留一份。

## 3. 磁盘账（实测）

| 项目 | 迁移前 | 迁移后 |
|---|---|---|
| 虚拟环境合计 | 17.7 GB | **7.7 GB** |
| 省下 | | **≈ 10 GB** |

拆开看：

- 删 `.venv-uvr`：−5.2 GB（UVR6 自带运行时接管）
- torch 硬链接去重：−4.1 GB（17210 个文件，实测释放）
- `.venv-tools` 合并：−0.5 GB（964 MB → 423 MB）

`du -sh .venv*` 单个查看仍会显示"每个环境 4 GB 多"，那是 du 按目录项计数；
用 `du -shc .venv*`（一次调用、按 inode 去重）或看磁盘剩余空间才是真实占用。

## 4. 硬链接的三条纪律

1. **必须同卷**。硬链接不能跨盘，所以 uv 缓存目录固定放在项目旁边：
   `UV_CACHE_DIR=<项目>/.uv-cache`（不是默认的 `%LOCALAPPDATA%`，那在 C:）。
2. **升级包只走包管理器**。pip / uv 安装时会先删再写，链接自然断开，另一个环境不受影响；
   千万不要手工改 `site-packages` 里的 `.py` / `.pyd`——那会同时改到两个环境。
3. **离线也能做**。`python -m musicx.tools.envshare` 会把多个环境里**内容完全相同**
   （size + sha256 双校验）的文件改成硬链接，默认 dry-run，`--apply` 才动手。
   这次的 4.1 GB 就是这么省下来的，全程没有重新下载任何东西。

## 5. UVR6 接入方式

### 5.1 运行时定位（`musicx/tools/uvr6.py`）

顺序：`MUSICX_UVR6` / `MUSICX_UVR6_ROOT` → Windows 卸载信息里的 `InstallLocation`
→ `%LOCALAPPDATA%\Programs\Ultimate Vocal Remover 6` 等默认目录 → `PATH` 里的 `UVR_CLI.exe`。

### 5.2 模型库归属（双轨）

- **装了 UVR6** → 直接复用它自己的 `models/`（`VR_Models` / `MDX_Net_Models` / `Demucs_Models`…）。
  GUI 装的模型，Musicx 立刻能选；一份权重，两个前端。
- **没装 UVR6** → 用项目自管库 `data/uvr6_models/`，目录结构照 UVR6 的规矩摆，
  以后装了 UVR6 可以用 `UVR_MODELS_DIR` 指过来，不用重下。
- 环境变量 `MUSICX_UVR6_MODELS` 可强制覆盖。

### 5.3 模型安装

UVR6 的 CLI **没有下载命令**（`list-models` / `devices` / `separate` / `make-model-card`），
Download Center 在 GUI 里，且带 sha256 校验与模型卡生成。
所以 Musicx 侧不做第二套下载器：点"下载/安装模型"会**拉起 UVR6 界面**，装完回来即可选到。
catalog 里 `[needs setup]` 的模型视为"不可用"，不会被拿去做分离。

### 5.4 分离调用

```
UVR_CLI.exe --models-dir <模型库> separate \
  --method {mdx|vr|demucs|ensemble} --model "<显示名>" \
  --output <目录> --format WAV --defaults [--cpu] <输入文件>
```

- **`--defaults` 必须加**：不加会读 GUI 保存的设置，其中"输出到输入目录"会让结果
  写到音频旁边而不是我们给的 `--output`（实测踩过）。
- 模型参数用的是**显示名**（`list-models` 打印的名字），不是文件名；
  `resolve_uvr_model()` 负责把老的文件名 id（`Kim_Vocal_2.onnx`）映射成显示名。
- 输出从 `Written:` 段解析绝对路径，比 audio-separator 的自定义 `RESULT:` 格式稳。
- 进度按 `File i/n` + `Loading model / Running inference / Saving` 阶段估算。

## 6. 本次迁移动作清单

- 新增 `musicx/tools/uvr6.py`：定位 / 探测 / catalog / 命令行构造 / 输出解析
- 重写 `separation.py` 的 UVR 段：`uvr_paths()` 返回 `(UVR_CLI.exe, 模型库)`，
  `check_uvr()` 走 `devices`+`list-models`，`uvr_catalog()` 读 UVR6 的 `model_catalog.json`（离线可读），
  两个 worker 统一走 `_uvr6_run()`
- 模型搬迁：`data/uvr_models/` 的 4 个权重 + 2 个 yaml → UVR6 的 `MDX_Net_Models/`，
  并把 `config_<model>.yaml` 改名成 `<model>.yaml`（UVR6 的命名约定）
- 删除：`.venv-uvr`、`.venv-analysis`、`.venv-mastering`、`.venv-fetch`、
  `musicx/separation/runners/uvr.py`（audio-separator 入口脚本）
- 新增 `.venv-tools`（uv 创建，423 MB）
- 硬链接去重：`.venv-pymss` / `.venv-denoise` / `.venv-whisper` 17210 个文件
- 安装器改造：`runtime.py` 增加 uv 抽象（`venv_command` / `pip_install_command` /
  `pip_bootstrap_command` / `uv_cache_dir`），`installers.py` 与 `app.py` 全部走这层；
  没装 uv 时自动退回 pip，行为不变
- `.gitignore` 收敛为 `.venv-*/` + `.uv-cache/`

## 7. 日常操作手册

| 场景 | 做法 |
|---|---|
| 新装一个引擎 | 先看它是否自带运行时；自带就只写 `catalog.py` 的检测分支，别建环境 |
| 装一个 pip 引擎 | 直接走工具页安装，安装器会自动用 uv + 项目内缓存（硬链接生效） |
| 换显卡 / 换 CUDA | 只需处理带 torch 的环境；`torch_install_plan()` 会检测 `cpu` 并强制重装 |
| 想清缓存腾地方 | 删 `.uv-cache/`（只影响下次安装速度）；**不要**删环境里的文件 |
| 想确认是否真省盘 | `du -shc .venv*` 或看磁盘可用空间；单个 `du -sh .venv-x` 会虚高 |
| 手动补去重 | `python -m musicx.tools.envshare --apply` |
| 指定 UVR6 位置 | `MUSICX_UVR6=D:\path\to\UVR`（也可指向 `UVR_CLI.exe`） |

## 8. 还没做 / 后续可选项（诚实清单）

1. **Demucs 仍走独立路径**：`.venv-demucs` 现在不存在，`check_demucs()` 只靠自动发现；
   而 UVR6 自己就能跑 Demucs v1-v4。彻底合并可以再省一套逻辑，但会动 `demucs_paths()` 的
   兼容分支，留到下一轮。
2. **Whisper 没重建**：仍能用（2.3 GB），只是没参与这次的硬链接共享；
   以后重建时把 `nvidia-cublas/cudnn` 一起交给 uv 缓存即可再省约 1.9 GB。
3. **UVR6 catalog 里带 URL 的 5 个模型**：理论上可以自己 sha256 校验后下载，
   但会与 UVR6 的安装契约重复，暂不做。
4. **`[needs setup]` 的模型卡**（如 `mel_band_roformer_karaoke_gabox`）：
   要在 UVR6 里补 `uvr.json` 才能跑；当前人声再分默认用已就绪的 MDX Karaoke 2 和 Viperx。
