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

## 8. 引擎抽象层：用户装的可能不是 UVR6

不能假设用户装了 UVR6。他可能只装了 UVR5（**只有 GUI，没有命令行**）、
可能装的是 audio-separator、Demucs-GUI、PyMSS，也可能是 MSST 仓库；
版本还各不相同。所以"谁能做分离"这件事被抽成三层：

```
上层（separation / api）   只问：有没有引擎能"separate"？
        ↓
注册表 registry            按能力挑，按优先级降级，收集"为什么用不了"
        ↓
provider × 5              各自知道怎么找自己、怎么列模型、怎么跑
```

### 8.1 provider 契约（`musicx/engines/base.py`）

每个引擎实现四件事，上层完全不关心它是什么：

| 方法 | 回答什么 |
|---|---|
| `probe()` | 装了没、什么版本、在哪、走 GPU 吗、模型几个 —— 永远返回对象，不抛异常 |
| `models()` | 统一结构的模型清单（`id / label / file / cached / needs_setup`） |
| `resolve(model)` | 用户给的名字 → 这个引擎真正要传的运行标识 |
| `plan()` | 命令行、环境变量、进度解析、产物怎么收（`RunPlan`） |

### 8.2 兼容矩阵（本机实测 / 未实测标注）

| 引擎 | 怎么被找到 | 状态 | 模型来源 | 本机 |
|---|---|---|---|---|
| **UVR6** | `MUSICX_UVR6` → 卸载信息 `InstallLocation` → 默认目录 → PATH | 可用，`UVR_CLI.exe` 无头 | 它自己的 `models/`（按架构分目录） | ✅ 实测 v6.0.0 / CUDA |
| **audio-separator** | `MUSICX_AUDIO_SEPARATOR` → `.venv-sep` / `.venv-uvr` → PATH → 自动发现 | 可用，Python API 优先 | 模型目录（UVR5 权重可直接用） | ⚠️ 未装，按契约实现 |
| **PyMSS** | `MUSICX_PYMSS_PYTHON` → `.venv-pymss` → 自动发现 | 可用，`pymss infer` | `--model-dir` | ✅ 实测 2.5.0 / 官方全量目录 |
| **Demucs** | `MUSICX_DEMUCS_PYTHON` → `.venv-demucs` → `Demucs-GUI` 嵌入式 | 可用，缺版本元数据也能认 | `TORCH_HOME` | ✅ 实测 4.1.0（嵌入式运行时，无 dist-info） |
| **MSST** | `MUSICX_MSST` → 常见目录（找 `inference.py`） | 可用，需 ckpt + yaml 配对 | `pretrained/` + `configs/` | ⚠️ 未装，按契约实现 |

**UVR5 用户怎么活**：UVR5 本体没有命令行，但权重是通用的。
provider `audio_separator` 就是这层翻译——它找到 audio-separator，就能加载 UVR5 的 `.pth/.onnx`。
模型目录会自动扫描 UVR5 的常见缓存（`~/.cache/uvr5_weights` 等）。

### 8.3 降级规则

优先级：`uvr6 → audio_separator → pymss → demucs → msst`。

- 没指定引擎：按优先级取第一个 **available**，降级时在 `notes` 里写明"从谁降下来的、为什么"。
- 指定了家族（前端传 `engine=uvr`）：**只在该家族内**挑，全部不可用就报错，**不会偷偷换成 PyMSS**——
  悄悄换引擎会让用户拿到和预期不符的分轨。
- 版本过旧：`outdated=True` + `min_version`，报错文案是"版本过旧（需要 X 以上）"，而不是笼统的"不可用"。

### 8.4 什么都没装时给用户什么

`GET /api/engines` 的 `guidance` 字段就是一份可直接展示的说明书，例如：

```
没有可用的分离引擎。已尝试：UVR6：未检测到 UVR6（找不到 UVR_CLI.exe）；
audio-separator：未检测到（也没有可复用的 UVR5 运行环境）；PyMSS：未检测到运行环境；
Demucs：未检测到运行环境；MSST：未检测到仓库（inference.py）。
可选装任意一个，装好后会自动识别，不需要再来配置：
· UVR6（推荐，自带命令行与模型库）…
· audio-separator（UVR5 权重也能直接用）…
```

### 8.5 新增的环境变量

| 变量 | 作用 |
|---|---|
| `MUSICX_UVR6` / `MUSICX_UVR6_CLI` | UVR6 安装目录 / UVR_CLI.exe |
| `MUSICX_AUDIO_SEPARATOR` | audio-separator 的 exe、venv 目录或 python |
| `MUSICX_PYMSS_PYTHON` / `MUSICX_PYMSS_MODELS` | PyMSS 解释器 / 模型目录 |
| `MUSICX_DEMUCS_PYTHON` / `MUSICX_DEMUCS_MODELS` | Demucs 解释器 / TORCH_HOME |
| `MUSICX_MSST` / `MUSICX_MSST_PYTHON` | MSST 仓库根目录 / 跑它的 Python |

## 9. 还没做 / 后续可选项（诚实清单）

1. **Demucs / PyMSS 的旧 worker 还在**：它们已经注册进引擎层（状态、模型、文案统一了），
   但执行仍走原来的 `_pymss_worker` / `_separation_worker`。等新链路跑稳一轮再删旧代码。
2. **audio-separator / MSST 只有契约级实现**：本机没装，逻辑按文档写、单元测试覆盖的是
   注册表与匹配，真机联调要等有条件的环境。
3. **Whisper 没重建**：仍能用（2.3 GB），只是没参与硬链接共享；重建时把
   `nvidia-cublas/cudnn` 交给 uv 缓存即可再省约 1.9 GB。
4. **UVR6 catalog 里带 URL 的 5 个模型**：可以自己 sha256 校验后下载，但与 UVR6 的安装契约重复，暂不做。
5. **`[needs setup]` 的模型卡**（如 `mel_band_roformer_karaoke_gabox`）：
   要在 UVR6 里补 `uvr.json` 才能跑；当前人声再分默认用已就绪的 MDX Karaoke 2 和 Viperx。

## 10. PyMSS 命令行约定（2026-12-15 修复）

PyMSS 的 `--model-dir` 是**子命令参数**，不是顶层参数。顶层只认 `--plugin-store`：

```
pymss download --model-dir <dir> <model>     # 对
pymss infer    --model-dir <dir> <model> -i in.wav -o outdir ...   # 对

pymss --model-dir <dir> download <model>     # 错：invalid choice: '<dir>'
```

写错位置的后果是子进程启动瞬间退出，任务里只看到一行 argparse 报错，下载与分离全部失效。
现在三处调用统一收口：

- 下载：`app._model_download_command()` 拼 `download --model-dir ...`
- 分离：`separation.pymss_infer_args()`，`_pymss_worker` 与 `engines/providers/pymss.py` 共用
- 回归：`tests/test_pymss.py` 断言子命令位置在 `--model-dir` 之前

下载任务本身也不再走 `_run_setup_command`（它只写日志不推进度），改为自己解析
tqdm 的 `%` 行：任务进度从 2% 跟着百分比走，到 100% 后刷新目录并标记"已下载"。

### 10.1 下载反馈与"先下载再分离"（同日补）

上一轮只修了后端命令，用户点了还是没反应——根因在前端：

- **下载按钮是死按钮**：`tools.js` 的 `[data-download]` 监听在 `bind()` 里直接绑到按钮上，
  但目录行是 `renderCatalogBody()` 异步渲染出来的，`bind()` 执行时这些按钮还不存在。
  改成事件委托到持久的 `#catalogBody` 容器。
- **切引擎的竞态**：上一个引擎目录还没回来时切 tab，`loading` 没有被复位，
  新引擎的目录永远不加载。加 `reqId` 序号丢弃过期响应，切 tab 时复位 `loading/error`。
- **行内反馈**：下载中按钮变 `下载中 47%`（禁用）+ 行内细进度条；失败显示红字 + 重试；
  完成后徽标变"已下载"、摘要计数 +1、工具卡"模型 x/y"同步刷新（只改这一行，不重绘目录表）。
- **分离前显式下载**：AI 处理页只列本机已下载或可复用的模型；没有可用模型时提供工具页下载入口。
  后端 worker 仍保留显式 `pymss download` 阶段，直接 API 请求不会依赖 infer 偷偷下载模型。
- **引擎探测提速**：`/api/engines` 的四个检测并行执行（原来串行 40s+）；
  `registry` 改为按 provider 单独缓存 + 线程池并行探测，`family_status("uvr")`
  只探测 uvr 家族成员，不再顺带把 pymss/demucs 一起测。

### 10.2 已知未做

- `/api/engines?force=1` 冷启动仍需十几秒（uvr6 的 CLI 探测占大头），只做了一次并行化。
- 工具页目录使用整表 innerHTML 重绘，搜索/切 tab 时略有开销。


## 11. 引擎探测缓存与分离面板「已下载」分类（2026-12-16）

### 11.1 探测缓存：status_cache（内存 + 磁盘 + 过期后台刷新）

原来 FFmpeg / Demucs / UVR / PyMSS / 各 AI 工具各自维护一份 2 分钟（有的 30 秒）
内存缓存，过期或重启进程后，工具页、分离面板、/api/engines 各等一遍（单次 12-40 秒）。

现在统一走 `musicx/core/status_cache.py`，落盘到 `data/status_cache.json`：

| key | 内容 |
|---|---|
| `ffmpeg` / `demucs` / `uvr` / `pymss` | 引擎状态（含 models 列表与 cached 标记） |
| `tool:<id>` | deepfilter / matchering / whisper / librosa / ytdlp |
| `provider:<id>` | 引擎层各 provider 状态（uvr6 / audio_separator / pymss / demucs / msst） |

- **TTL 10 分钟**内直接读内存/磁盘；
- **过期但磁盘有旧结果（7 天内）**：先返回旧值，同时后台线程刷新
  （`tests/test_status_cache.py` 覆盖）；
- `force=True` 同步重测并写盘；
- 失效点：模型下载走后端 `invalidate_model_catalog("pymss")`，只就地重算 `models`
  字段（不重跑 torch 探测）；「重新扫描」清 UVR 的缓存；安装完成后
  `engine_registry.invalidate()` + `check_*(force=True)` 重写。
- 顺带把 `tool_statuses()`、`/api/tools`、`/api/engines` 里互相独立的探测并行提交；
  registry 改为按 provider 单独缓存，查 UVR 家族不再顺带拖上 pymss/demucs。

实测（本机）：冷启动（无磁盘缓存）首次 `/api/tools` 12.96s；**重启进程后 1.0s**
（原来 12.9s），`/api/engines` 0.0s；过期后先 1.18s 返回旧值，后台 0.4s 完成刷新。

### 11.2 分离面板模型列表

- 处理列表只显示本机已下载或可复用的模型，并保留原始用途分组标签；
- UVR / PyMSS 官方目录在进入 AI 处理页后异步加载，加载完成后刷新首页分类统计；
  下载数按用途分类统计，并将 `cached` 与 `reused_from` 都视为本机可用；
- 人声 / 伴奏分离按双轨及人声/伴奏提取模型筛选，伴奏拆分按多轨 / 乐器目标筛选；
  无法进一步判定用途的分离模型会在这两个分类中都显示，并标注「其他」；
  PyMSS 的 `target_stem` 用于补足分类，UVR 无分离方法的 AudioSR / UniverSR 不进入分离列表；
  人声拆分用于主唱 / 和声；
  两种分离分类都固定输出到轨道，并自动在所选主轨下创建子轨。
- 某引擎没有已下载模型时，页面提供居中的模型下载入口与模型目录管理入口。


## 12. 模型目录管理 + 模型目录/列表缓存（2026-12-17）

### 12.1 现在模型是怎么搜出来的

1. **候选目录**（`models_registry.roots()`）：
   - 内置默认 `default_roots()`：Torch home 类（`Demucs/models`、`~/.cache/torch`、
     `LOCALAPPDATA/torch` 等，归 Demucs）、UVR 目录（`data/uvr_models`、
     `~/.cache/audio-separator-models`、`~/.cache/uvr5_weights`、UVR6 自带 model dir 等）；
   - 用户手动添加（`model_roots` 表，`source=user`）；
   - 自动发现（`POST /api/models/discover` 扫卸载信息 / PATH / 常见安装目录，`source=discovered`）；
   - 统一总库（setup 设置的 `model_root` 拆出的 `demucs/`、`uvr/`，`source=managed`）；
   - 环境变量 `MUSICX_MODEL_DIRS`（`source=env`）。
2. **扫描**（`models_registry.scan()`）：每个目录递归最多 3 层、单目录最多 4000 个权重文件，
   按扩展名/文件名判断 Demucs / UVR，写入 `data/models.db` 的 `model_files`；
   `ensure_model_index()` 默认 1 小时才会重扫一次（手动"重新扫描"强制）。
3. **官方目录**（`/api/models/catalog?engine=`）：
   - PyMSS：`pymss list --json`（全量模型，含 relpath / 分类 / 大小），
     `cached = (模型目录 / relpath).exists()`；
   - UVR：引擎层 `model_index()` + 内置中文别名，回退官方 `model_catalog.json`。
   - 分离面板再把官方目录合并进内置常用列表（去重：忽略扩展名，保留内置条目并补大小/缓存标记）。

**用户选择空间（这次新增）**：每个目录可以启用/停用（内置目录也能停），可添加新目录并选引擎角色
（通用 / UVR / Demucs），可移除手动/自动发现的目录；统一总库仍由 setup 页设置。

### 12.2 模型目录管理窗口

- 入口：工具页「模型下载」标题右侧 **模型目录管理** 按钮；或直接 `/tools?manage=1`（自动打开）；
  分离面板模型标题栏的 **管理目录** 链接。
- 窗口里：每个目录一行 —— 开关（启用/停用）、完整路径、来源标签（内置默认/手动添加/自动发现/统一总库/环境变量）、
  引擎标签（通用/UVR/Demucs）、该目录下已索引模型数、"目录不存在"提示、移除（仅手动/自动发现）；
  顶部显示已索引总数（Demucs / UVR 分开）、上次扫描时间、统一下载目录；底部有重新扫描全部、深度搜索本机。
- 添加目录：「浏览…」打开**只读文件夹浏览器**（`GET /api/fs/dirs`，列出磁盘/主目录 → 子目录逐级进入，
  或用"使用当前目录"直接选中，路径可手改）；确认后走 `POST /api/models/roots`。
- 后端：`model_root_prefs(path, enabled, updated_at)` 表存开关；`scan()` 跳过停用目录，
  重扫会把停用目录的文件从索引里清掉；`status().roots[]` 增加 `enabled / exists / model_count`。
  接口：`PATCH /api/models/roots {path, enabled}`、`DELETE` 移除（清 prefs）、`GET /api/models` 含新字段；
  目录变更后统一 `ensure_model_index(force=True)` + `invalidate_model_catalog("uvr")`。

### 12.3 目录 / 列表缓存

- `pymss_catalog` / `uvr_catalog` 不再只用进程内 1 小时缓存，改走 `status_cache`
  （键 `catalog:pymss` / `catalog:uvr`，TTL=3600s，落盘 `data/status_cache.json`）：
  过期先返旧值并后台重跑；`force=1`（工具页/分离面板的"刷新目录"）同步刷新。
- 模型下载完成后的 `invalidate_model_catalog("pymss")` 只**就地重算**目录条目与状态里的
  `cached` 标记（不再重跑 `pymss list`）；`pymss_model_info` 按归一化名匹配
  （内置 `UVR-DeNoise-Lite` ↔ 目录 `UVR-DeNoise-Lite.pth`）。
- 实测：重启进程后 `/api/models/catalog?engine=pymss` **0.007s**（原来每次冷启动要重跑
  几秒的 `pymss list`），`/api/models` 0.03s，`/api/engines` 0.06s。

### 12.4 分离面板模型列表（修"显示不全）

根因两个：
1. 官方目录在选引擎后才请求（`pymss list` 冷启动约 2–6 秒），期间只有内置 18 个；
2. `.sep-model-list` 被限死在 `max-height: 214px` 的内部滚动框里，全量目录模型要在一个
   小盒子里滚很长距离 —— 看什么都像"显示不全"。

改法：
- 去掉内部高度限制，列表完整展开、由右侧栏整体滚动；卡片加 `min-width:0/overflow:hidden`
  防止长文件名撑破侧栏（原来靠内层 `overflow-x:hidden` 掩盖）。
- 模型区加搜索框：按名称 / 文件名 / 分类 / 规格过滤，分类标题实时显示过滤后数量，无结果给出提示；
  切换引擎自动清空搜索。
- 目录合并中显示 "加载完整目录…"、失败显示 "目录加载失败"，加载完成后自动重绘；
  头部新增 **刷新目录**（`force=1` 强制刷新）+ **管理目录** 链接。
- 已有"已下载 · N"分组和卡片的原子分类标签保留；实测 PyMSS 全量目录加载完成后
  （有盘缓存时约 2.4s 内就绪，之后秒开），列表容器 scrollHeight=clientHeight，无横向溢出，
  搜 `denoise` 命中 5 个模型（`修复 / 降噪 · 2`、`降噪/串音抑制 · 3`）。


## 13. 界面层次化：主/子轨折叠、素材库整块可折叠、手形光标（2026-12-17）

### 13.1 主轨 / 子轨（分离分轨）

- **后端落位**：`_place_stem_tracks` 改为直接在**主轨及其已有子轨之后**新建轨道
  （`parent_id = clip.track_id`，位置 `insert_after + 1 + i`，其余轨道 position 顺延）；
  不再复用任意空轨道，再次分离会把新子轨追加在已有子轨组末尾。
- **子轨归位**：`PATCH /api/tracks/<id>` 设置 `parent_id` 后调用 `_move_track_under_parent`，
  把该轨（连同其子轨）挪到父轨整组的正下方；先扣掉移动子树避免"自己阻塞自己"。
- **整组移动**：`POST /api/tracks/<id>/move` 改为按块：主轨带全部子轨整组越过相邻主轨组；
  子轨只在同级兄弟之间交换，不能移出父轨。
- **复制**：副本插在原轨道（含子轨）整组之后。
- **前端折叠**：`state.collapsedTracks`（Set，按项目存 `musicx.collapsedTracks.<projectId>`），
  `toggleTrackCollapsed` 收合时同时把落在隐藏子轨上的选中片段 / 激活轨收回主轨。
  主轨头新增 `.th-collapse` 折叠按钮（▾/▸）、`.th-childcount` 子轨数徽标
  （折叠后显示 `+N`），元信息显示 `N 个片段 · N 条子轨` / `已折叠` / `子轨`。
- **时间线几何**：`Timeline.trackLayout()` 按（state.tracks, collapsedTracks）缓存可见行映射；
  `contentHeight / trackTopY / trackIndexAt / drawWaveLayer` 都按可见行绘制与命中，
  `trackIndex` 仍是 `state.tracks` 全量下标（app.js 的拖放/包络/频谱等无需改语义）。
  选框全选、复制粘贴等跳过隐藏子轨；频谱面板/采样拖动的 y 也改用 `trackTopY`。
- **自动展开**：`applyProject` 发现新出现的子轨（分离刚生成）会自动把对应主轨从折叠集合移除；
  项目切换/首次加载按项目读取折叠状态并清理失效 id；右键菜单/管理弹窗加入折叠项与子轨标记。
- 实测（临时项目 4 轨）：挂 2 个子轨 → 子轨紧凑排在主轨下；折叠后仅剩主轨(+2)与另一主轨，
  画布上子轨波形同步隐藏；刷新页面折叠保持；展开恢复；测试后临时项目已删除。

### 13.2 素材库折叠与分离素材

- **整条标题可点**：点击「素材库」标题栏任意空白处（不含链接/上传按钮）直接收起/展开，
  去掉原来的 `×` 小按钮，只保留一个指向左侧的 chevron 指示；键盘 Enter/Space 同样生效。
- **收起后的展开条**：`#app.hide-left` 不再把左栏 `display:none`，而是收成 30px 宽的
  `.library-rail`（图标 + 竖排「素材库」），点它即可展开；顶栏 `#btnToggleLibrary` 仍可切换。
- **分离结果保持独立**：再平衡生成的分轨和混合素材都以独立素材行显示，不能再合并或
  折叠到主素材下面。每行保留所属角色（人声 / 伴奏 / 再平衡等）和当前再平衡音量，
  可直接拖到轨道或点击插入按钮。
- 实测：点标题 → `hide-left` 生效、左栏 30px、rail 显示；点 rail / 顶栏按钮恢复；
  同一主素材多次分离后，每次生成的分轨都仍可分别找到和使用。

### 13.3 手形光标

- 旧 `Drag.svg` 是一个近似圆角回形针的图形，缩到 18px 后像个小圈。
  新画了 28×28 的张开手掌 `Drag.svg`（#f8fafc 填充 + #0b1014 描边，深浅底都清晰）
  与握拳 `DragActive.svg`；`--cursor-grab` / `--cursor-grabbing` 热点改为 `15 13` / `15 14`，
  `CURSOR_HAND_ACTIVE` 也指向 `DragActive.svg`。
- 新增 `tests/test_track_hierarchy.py`（6 项：子轨归位、整组移动、兄弟交换、复制、分轨落位），
  全套 179 项测试通过，`tests/player_rate_test.mjs` 通过。


## 14. 从链接导入支持 B 站视频 + 扫码登录（2026-12-17）

入口：素材库「链接」按钮（`#btnAssetUrl`）。原来的 `askText` 单行输入替换为专用弹窗
（`#linkImportDialog`）：多行输入框、实时识别提示、B 站登录状态行、扫码登录 / 退出按钮。

### 14.1 输入解析（`musicx/features/bilibili.py`）

- 整段粘贴可以直接是分享文案：`【标题】 https://b23.tv/xxxx 复制此链接…`
- 支持：裸 `BV` 号 / 完整链接、`av` 号、番剧 `ep` / `ss`、`b23.tv` / `bili2233.cn` / `acg.tv` 短链、
  `m.bilibili.com` 移动端链接、带 `?p=N` 的分 P；自动剥离 `spm_id_from` / `vd_source` 等跟踪参数。
- 短链在下载阶段用移动 UA 展开重定向，再规范化到 `www.bilibili.com/video/BV…/?p=N`（接口层不联网）。
- 非 B 站 http(s) 链接原样交给 yt-dlp；直链路径带中文也可以（整段就是一个 URL 时不过正则裁剪）。
- 其余 B 站页面（空间合集、收藏夹等）保留原 URL，仍附带 Cookie。

### 14.2 下载（`musicx/features/downloader.py`）

- 仍是 `yt-dlp -f bestaudio/best --no-playlist`，新增 `--newline --progress`：worker 按百分比把任务
  进度从 5% 推到 95%，状态栏显示「链接导入：正在下载音频 45%」。
- B 站链接：不传 `--restrict-filenames`（会丢掉中文标题），改用模板 `%(title).80s.%(ext)s` +
  yt-dlp 自带非法字符清理。**不要用 `--trim-filenames`**：它按整条绝对路径长度扣减，实测长路径下
  会把标题截成 `【官方 MV】N`。
- 登录 Cookie 写成 Netscape cookie 文件（`--cookies`）；失败时把 yt-dlp 报错翻译成人话
  （需要登录 / 需要大会员 / 地区限制 / 视频不存在 / 网络失败）。
- 扫码登录回调 URL 里的 `SESSDATA` 是百分号编码的：解析时不能 unquote，否则 Cookie 失效
  （`test_qr_generate_and_poll_success` 锁定）。

### 14.3 登录态

- 新接口：`GET /api/bilibili/auth`、`GET /api/bilibili/login/qr`、`GET /api/bilibili/login/poll?key=`、
  `POST /api/bilibili/logout`。
- 二维码用 `segno` 生成 SVG（新依赖，已加入 `requirements.txt` 与 `start.bat` 自检）。
- Cookie 落在 `data/bilibili_auth.json`；若本机有独立下载器 `%APPDATA%/yutto-gui/auth.json`
  且未在 Musicx 退出过，会自动复用。退出写入 tombstone，避免又回落到旧下载器的 Cookie。
- 状态验证走 `api.bilibili.com/x/web-interface/nav`，缓存 60s；离线时保留本地登录态并标注（离线）。

### 14.4 验证

- 真浏览器（临时项目，测后已删并切回原项目）：粘贴分享文案 → 提示「已识别为 B 站链接」→
  扫码弹窗出真二维码 SVG → 开始导入 → 状态轨迹
  `正在解析链接… 3% → 正在下载音频 9% → 正在导入素材… 97% → 已导入：【官方 MV】Never Gonna Give You Up - Rick Astley.m4a`，
  素材库出现带中文名的素材、时间线自动插入片段，无控制台错误。
- 测试：`tests/test_bilibili.py`（17 项）、`tests/test_bilibili_api.py`（5 项），全套 201 项通过。


## 15. AI 处理分类与定位器编辑

- AI 处理首页区分人声 / 伴奏双轨分离、人声拆分与伴奏多轨拆分；
  双轨和多轨分离固定输出到轨道，并在所选主轨下自动创建子轨，不提供原地再平衡选项。
  模型按输出类型过滤，只显示本机已下载 / 可复用项；无法确定用途的分离模型同时显示在双轨与多轨分类下，
  并统一标记「其他」。
- 引擎卡片从完整目录动态显示总量与本机缓存数；分类统计等待 UVR / PyMSS 目录加载完成，
  不再使用固定模型总数。
- 时间轴顶部 L / R 标签仍负责跳转；相邻时间值按播放头相同的单位显示为独立可编辑段，
  Enter 提交、Escape 取消。两端顺序自动保持，定位器范围按项目分别持久化。


## 16. 大文件上传：请求体上限与分片上传

### 16.1 现象与定位

上传大视频（如 `VID_20261222_195539.mp4`）时报错 `The data value transmitted exceeds the capacity limit.`。
这是 Werkzeug 的 `RequestEntityTooLarge`（HTTP 413）默认英文描述，不是数据库字段容量问题
（SQLite 只存素材路径，不存二进制），也不是前端 FormData/base64 编码问题（上传走 `multipart/form-data`）。

触发点在 Flask 的 `app.config["MAX_CONTENT_LENGTH"]`（原写死 500 MB）；
若部署在 nginx / Caddy / 反向代理后，代理的 `client_max_body_size`（nginx 默认 1 MB）会先于 Flask 拦截请求，
此时需要在代理层同步调高，否则分片请求仍会被拒。

### 16.2 可配置上限与分片协议

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `MUSICX_MAX_UPLOAD_MB` | `500` | 单次 HTTP 请求体上限（MiB，1–65536），对应 `MAX_CONTENT_LENGTH` |
| `MUSICX_MAX_TOTAL_UPLOAD_MB` | `4096` | 单个文件总大小上限（MiB），直传和分片上传都校验 |

`UPLOAD_CHUNK_SIZE` 固定为 16 MiB，远低于单次请求上限。前端 `GET /api/upload/config` 读取配置：

- 文件超过 `max_total_bytes`：前端直接给出 413 中文提示，不发请求；
- 文件 `<= chunk_size`：沿用原 `POST /api/assets` 直传；
- 文件 `> chunk_size`：逐片 `POST /api/uploads/chunk`（16 MiB/片，支持同序号覆盖重试），
  完成后 `POST /api/uploads/complete` 流式按序拼接并调用与原直传相同的抽音轨/登记/频谱预热流程；
  失败时尽力 `DELETE /api/uploads/<upload_id>` 清理 `data/assets/.uploads/` 下的临时分片。

413 响应改为中文可操作 JSON（`code: "upload_too_large"`），带 `max_request_bytes`、`max_total_bytes`，
并提示调整 `MUSICX_MAX_UPLOAD_MB` 与代理 `client_max_body_size`。

### 16.3 部署配置示例

Docker Compose 已在 `.env` 中透传上述两个变量，按需设置即可：

```env
MUSICX_MAX_UPLOAD_MB=500
MUSICX_MAX_TOTAL_UPLOAD_MB=4096
```

若前置 nginx，需至少允许一个分片加表单开销，例如：

```nginx
client_max_body_size 64m;
```

直接提高 `MUSICX_MAX_UPLOAD_MB` 也能让大文件走原直传，但内存与超时压力更大；推荐保持分片上传开启，
只调大 `MUSICX_MAX_TOTAL_UPLOAD_MB` 以支持更大的单文件。

### 16.4 验证

`tests/test_chunked_upload.py`（5 项）：上传配置接口、413 JSON 提示、分片重传与取消、非法 `upload_id` 拒绝、
按序拼接后字节逐一比对并登记素材。实际执行结果见 `docs/regression-checklist.md`。


## 17. 启动工程选择页

### 17.1 路由与流程

| 路由 | 作用 |
|---|---|
| `/` | 首次配置未完成 → `/setup`；否则 → `/projects` |
| `/projects` | 工程选择页（`static/projects.html`）：新建工程、最近工程、全部工程、空状态 |
| `/editor` | 编辑器（`static/index.html`），支持 `?project=<id>` 恢复指定工程 |

选择页新建或打开工程时调用既有 `POST /api/projects` / `POST /api/projects/<id>/activate`，
然后跳转 `/editor?project=<id>`；编辑器启动时按 `?project=<id>` 显式激活一次，再走原有 `syncProject()`。
编辑器顶栏新增 **工程** 按钮（`href="/projects"`）可随时返回选择页。

### 17.2 最近工程与空状态

- `GET /api/projects` 在原有 `projects` / `active_project_id` 基础上新增 `recent_projects`（最多 8 条，
  按最近新建/激活顺序）与 `created_at`；这两项仅增字段，不破坏原消费方。
- 最近工程列表存在 `app_state` 的 `recent_project_ids`，不改数据库表结构或工程配置格式；删除工程时同步清理。
- 列表为空时只读接口**不自动创建工程**，选择页显示“还没有工程”并引导新建；无最近记录时显示对应提示。
- `/projects?project=<id>` 可用于恢复指定工程；id 不存在时显示错误并清除查询参数。

### 17.3 验证

- Python：`tests/test_project_picker.py`（6 项）与 `tests/test_api.py` 的 Setup/路由断言。
- Node：`tests/project_picker_test.mjs`（4 项）覆盖页面入口、返回链接、最近工程去重与跳转地址。
- 浏览器实测：启动重定向 `/projects` → 新建工程进入 `/editor?project=2` → 顶栏返回后最近工程首位显示新工程 →
  点击最近工程回到编辑器；全程无控制台/网络错误。结果见 `docs/regression-checklist.md`。
