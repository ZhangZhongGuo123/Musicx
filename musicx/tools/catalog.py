"""可选工具目录。

只描述“有哪些工具、属于哪一类、怎么安装”，具体检测与安装执行仍留在
app.py / separation.py，避免这个文件反过来依赖 Flask 或数据库。

新增工具时在这里登记一条，前端工具页会自动出现对应卡片。
"""

from __future__ import annotations

CATEGORIES = [
    {"id": "required", "title": "必需组件", "desc": "缺少时无法导入、渲染或导出"},
    {"id": "separation", "title": "AI 分离引擎", "desc": "人声、伴奏与多轨分离"},
    {"id": "repair", "title": "AI 修复与增强", "desc": "降噪、去混响与人声增强"},
    {"id": "mastering", "title": "母带与响度", "desc": "参考母带匹配与成品化"},
    {"id": "analysis", "title": "识别与分析", "desc": "歌词识别、调性、和弦与节拍"},
    {"id": "import", "title": "素材导入", "desc": "从链接或外部来源获取音频"},
    {"id": "dsp", "title": "音频处理", "desc": "变速、变调等高质量 DSP"},
]

TOOLS = [
    {
        "id": "ffmpeg",
        "name": "FFmpeg",
        "category": "required",
        "required": True,
        "tagline": "解码 · 转码 · 渲染 · 滤镜",
        "desc": (
            "Musicx 的核心依赖：素材导入、波形、效果链与导出都由 FFmpeg 完成。"
            "缺少 FFmpeg 时工程仍可打开，但无法处理或导出音频。"
        ),
        "approx_size": "约 120 MB",
        "homepage": "https://ffmpeg.org/",
        "license": "LGPL / GPL",
        "install_note": "通过 winget 安装 Gyan.FFmpeg 完整构建，安装后自动刷新 PATH。",
    },
    {
        "id": "demucs",
        "name": "Demucs",
        "category": "separation",
        "required": False,
        "gpu_capable": True,
        "tagline": "四轨 / 六轨分离",
        "desc": (
            "Meta 的 HTDemucs 系列：鼓、贝斯、人声、其他四轨，"
            "另有带吉他/钢琴的六轨模型。速度与质量均衡，适合作为默认引擎。"
        ),
        "approx_size": "约 2.5 GB（含 PyTorch）",
        "homepage": "https://github.com/facebookresearch/demucs",
        "license": "MIT",
        "install_note": "安装到独立的 .venv-demucs，不会影响主环境。",
    },
    {
        "id": "uvr",
        "name": "UVR6",
        "category": "separation",
        "required": False,
        "gpu_capable": True,
        "external": True,
        "tagline": "MDX · VR · Demucs · RoFormer · 集成模式",
        "desc": (
            "Ultimate Vocal Remover 6：MDX-Net、VR Arch、Demucs v1-v4、BS/Mel-Band RoFormer、"
            "SCNet、Bandit、Apollo 修复等，支持人声/伴奏、降噪、去混响、鼓组拆分与卡拉 OK。"
            "Musicx 直接驱动它自带的 UVR_CLI.exe，不再单独装一套 Python 运行时。"
        ),
        "approx_size": "约 6 GB（整包自带 torch / onnxruntime / ffmpeg）",
        "homepage": "https://ultimatevocalremover.com/",
        "license": "MIT",
        "venv": "",
        "install_note": "装好 UVR6 后自动复用它的命令行与模型库；模型在 UVR6 的 Download Center 里安装。",
    },
    {
        "id": "pymss",
        "name": "PyMSS",
        "category": "separation",
        "required": False,
        "gpu_capable": True,
        "tagline": "326 个模型 · 新一代 SOTA 合集",
        "desc": (
            "当前业内主流的开源分离模型合集：BS / Mel-Band RoFormer、Conformer、"
            "MDX23C、SCNet、Bandit v1/v2、Apollo 修复、HTDemucs 与 UVR VR，"
            "支持 NVIDIA / AMD / Intel / Apple / 国产 GPU 与 CPU。"
        ),
        "approx_size": "约 3 GB（含 PyTorch）",
        "homepage": "https://pymss.net/",
        "license": "MIT",
        "install_note": "安装到独立的 .venv-pymss；模型按需下载，可先在工具页预下载。",
    },
    {
        "id": "rubberband",
        "name": "Rubber Band",
        "category": "dsp",
        "required": False,
        "tagline": "高质量变速 · 变调",
        "desc": (
            "Cubase / Audition 同级别的时间伸缩算法，由 FFmpeg 构建直接提供。"
            "当前 build 是否包含会自动检测，无需单独安装。"
        ),
        "approx_size": "随 FFmpeg",
        "homepage": "https://breakfastquay.com/rubberband/",
        "license": "GPL",
        "detect_only": True,
        "install_note": "完整版 FFmpeg 通常已内置；缺失时片段伸缩会自动退回 atempo。",
    },
    {
        "id": "deepfilter",
        "name": "DeepFilterNet3",
        "category": "repair",
        "required": False,
        "tagline": "AI 语音 / 人声降噪",
        "desc": (
            "全频带 48 kHz AI 降噪，针对底噪、空调声、电流声与呼吸声。"
            "CPU 也能接近实时运行；去混响请配合 UVR 的 DeReverb 模型。"
        ),
        "approx_size": "约 350 MB（CPU）/ 约 2.8 GB（GPU）",
        "homepage": "https://github.com/Rikorose/DeepFilterNet",
        "license": "MIT / Apache-2.0",
        "venv": ".venv-denoise",
        "gpu_capable": True,
        "torch_packages": ["torch", "torchaudio"],
        "pip": ["deepfilternet", "soundfile"],
        "module": "deepfilternet",
        "package": "deepfilternet",
        "require_modules": ["torch", "soundfile"],
        "gpu_check": "torch",
        "install_note": "自动检测显卡：NVIDIA 安装 CUDA 版 PyTorch，否则安装 CPU 版。",
    },
    {
        "id": "matchering",
        "name": "Matchering",
        "category": "mastering",
        "required": False,
        "tagline": "参考母带匹配",
        "desc": (
            "以一首成品歌为参考，自动匹配 RMS 响度、频响、峰值和立体声宽度，"
            "把当前片段处理成接近参考母带的成品感。"
        ),
        "approx_size": "约 200 MB",
        "homepage": "https://github.com/sergree/matchering",
        "license": "GPL-3.0",
        "venv": ".venv-tools",
        "pip": ["matchering"],
        "module": "matchering",
        "package": "matchering",
        "install_note": "装进共享的 .venv-tools（与 librosa / yt-dlp 同环境，公共依赖只留一份）。",
    },
    {
        "id": "whisper",
        "name": "faster-whisper",
        "category": "analysis",
        "required": False,
        "tagline": "歌词识别与自动对时",
        "desc": (
            "本地语音识别：把选中片段的人声转成带时间轴的歌词行，"
            "直接写入歌词轨。模型按需下载，支持中英文自动识别。"
        ),
        "approx_size": "约 300 MB + 模型",
        "homepage": "https://github.com/SYSTRAN/faster-whisper",
        "license": "MIT",
        "venv": ".venv-whisper",
        "gpu_capable": True,
        "pip": ["faster-whisper", "av<19"],
        "module": "faster_whisper",
        "package": "faster-whisper",
        "require_modules": ["faster_whisper", "av"],
        "gpu_check": "ctranslate2",
        "cuda_pip": ["nvidia-cublas-cu12", "nvidia-cudnn-cu12>=9"],
        "install_note": "自动检测显卡：NVIDIA 额外安装 CUDA 运行库，识别时优先 GPU。",
    },
    {
        "id": "librosa",
        "name": "Librosa 音乐分析",
        "category": "analysis",
        "required": False,
        "tagline": "调性 · 和弦 · 节拍",
        "desc": (
            "行业标准的音乐分析库：检测调性与大小调、和弦进行、BPM 与节拍位置。"
            "Essentia 在 Windows 没有官方 wheel，因此这里改用同级别的 librosa。"
        ),
        "approx_size": "约 150 MB",
        "homepage": "https://librosa.org/",
        "license": "ISC",
        "venv": ".venv-tools",
        "pip": ["librosa", "soundfile"],
        "module": "librosa",
        "package": "librosa",
        "install_note": "装进共享的 .venv-tools；分析与母带共用这一套 numpy / scipy / librosa。",
    },
    {
        "id": "ytdlp",
        "name": "yt-dlp",
        "category": "import",
        "required": False,
        "tagline": "从链接导入音频",
        "desc": (
            "把受支持网站的音视频链接直接下载为音频素材并插入时间线，"
            "适合整理参考曲、采样与翻唱素材。请只在拥有相应权限时使用。"
        ),
        "approx_size": "约 30 MB",
        "homepage": "https://github.com/yt-dlp/yt-dlp",
        "license": "Unlicense",
        "venv": ".venv-tools",
        "pip": ["yt-dlp"],
        "module": "yt_dlp",
        "package": "yt-dlp",
        "install_note": "装进共享的 .venv-tools；下载链接需要本机网络可访问。",
    },
]


def catalog() -> list[dict]:
    return [dict(item) for item in TOOLS]


def tool(tool_id: str) -> dict | None:
    for item in TOOLS:
        if item["id"] == tool_id:
            return dict(item)
    return None


def installable_ids() -> set[str]:
    return {
        item["id"]
        for item in TOOLS
        if not item.get("detect_only") and item["id"] != "rubberband"
    }
