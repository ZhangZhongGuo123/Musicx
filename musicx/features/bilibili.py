"""B 站链接解析、扫码登录与 yt-dlp 辅助。

从链接导入既要能接收普通 http(s) 音频地址，也要能吃下用户随手复制的
B 站分享文案（如「【标题】 https://b23.tv/xxxx」）、裸 BV/av 号、番剧 ep/ss
以及分 P 链接。登录态走 B 站官方扫码接口，Cookie 只存本机 data/bilibili_auth.json。
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.parse
import urllib.request
from pathlib import Path

from musicx.tools import runtime

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
MOBILE_UA = (
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
)

_SHORT_HOSTS = ("b23.tv", "bili2233.cn", "acg.tv")


def _is_bili_host(host: str) -> bool:
    host = (host or "").lower()
    return host == "bilibili.com" or host.endswith(".bilibili.com") or any(
        host == short or host.endswith("." + short) for short in _SHORT_HOSTS
    )


def _is_short_host(host: str) -> bool:
    host = (host or "").lower()
    return any(host == short or host.endswith("." + short) for short in _SHORT_HOSTS)


_URL_CHARS = r"[A-Za-z0-9\-._~:/?#\[\]@!$&()*+,;=%]"
_URL_RE = re.compile(rf"https?://{_URL_CHARS}+", re.I)
_BARE_DOMAIN_RE = re.compile(
    rf"(?<![A-Za-z0-9./])(?:(?:www|m)\.)?(?:bilibili\.com|b23\.tv|bili2233\.cn|acg\.tv)/{_URL_CHARS}+",
    re.I,
)
_BV_RE = re.compile(r"(?<![0-9A-Za-z])(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])")
_AV_RE = re.compile(r"(?<![0-9A-Za-z])av(\d+)(?![0-9A-Za-z])", re.I)
_EP_RE = re.compile(r"(?<![0-9A-Za-z])ep(\d+)(?![0-9A-Za-z])", re.I)
_SS_RE = re.compile(r"(?<![0-9A-Za-z])ss(\d+)(?![0-9A-Za-z])", re.I)
_TRAILING = ".,;:!?)]}>，。；：！？、）】」』'\""


def _strip_trailing(text: str) -> str:
    return (text or "").strip().rstrip(_TRAILING).strip()


def extract_candidate(raw: str) -> str:
    """从任意粘贴文本里找出唯一候选地址（URL、分享文案或裸 BV/av/ep/ss 号）。"""
    text = (raw or "").strip()
    if not text:
        raise ValueError("请粘贴 B 站视频链接")
    # 整段就是一个地址：允许路径里带中文（直链音频常见）
    if re.match(r"^https?://\S+$", text, re.I):
        return _strip_trailing(text)

    match = _URL_RE.search(text)
    if match:
        return _strip_trailing(match.group(0))

    match = _BARE_DOMAIN_RE.search(text)
    if match:
        return _strip_trailing("https://" + match.group(0))

    match = _BV_RE.search(text)
    if match:
        return f"https://www.bilibili.com/video/{match.group(1)}/"
    match = _AV_RE.search(text)
    if match:
        return f"https://www.bilibili.com/video/av{match.group(1)}/"
    match = _EP_RE.search(text)
    if match:
        return f"https://www.bilibili.com/bangumi/play/ep{match.group(1)}"
    match = _SS_RE.search(text)
    if match:
        return f"https://www.bilibili.com/bangumi/play/ss{match.group(1)}"
    raise ValueError("没有识别到链接：请粘贴 B 站视频链接、BV 号或 http(s) 链接")


def parse_bilibili(url: str) -> dict | None:
    """解析 B 站链接；不是 B 站链接返回 None。

    返回 {"kind", "id", "part", "bilibili", "url"}：
    - video：/video/BV… 或 /video/av…，保留?p=N
    - bangumi：/bangumi/play/ep… 或 ss…
    - short：b23.tv / bili2233.cn / acg.tv，稍后由 resolve_short 展开
    - page：其余 B 站页面（空间列表、合集、收藏夹…），原样交给 yt-dlp
    """
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if not _is_bili_host(host):
        return None
    path = parts.path or "/"
    query = urllib.parse.parse_qs(parts.query)
    part: int | None = None
    if query.get("p"):
        try:
            part = int(str(query["p"][0]).strip())
            if part < 1:
                part = None
        except (TypeError, ValueError):
            part = None

    if _is_short_host(host):
        clean = url.split("#", 1)[0]
        return {"kind": "short", "id": path.strip("/"), "part": part, "bilibili": True, "url": clean}

    match = re.match(r"^/video/(BV[0-9A-Za-z]{10}|av\d+)/?$", path, re.I)
    if match:
        ident = match.group(1)
        if ident.lower().startswith("bv"):
            ident = "BV" + ident[2:]
        else:
            ident = "av" + ident[2:]
        canonical = f"https://www.bilibili.com/video/{ident}/"
        if part and part > 1:
            canonical += f"?p={part}"
        return {"kind": "video", "id": ident, "part": part, "bilibili": True, "url": canonical}

    match = re.match(r"^/bangumi/play/(ep\d+|ss\d+)/?$", path, re.I)
    if match:
        ident = match.group(1).lower()
        return {
            "kind": "bangumi",
            "id": ident,
            "part": None,
            "bilibili": True,
            "url": f"https://www.bilibili.com/bangumi/play/{ident}",
        }

    return {"kind": "page", "id": "", "part": part, "bilibili": True, "url": url}


def resolve_short(url: str, timeout: float = 8.0) -> str:
    """展开 b23.tv 这类短链；失败时原样返回，让 yt-dlp 自己再试。"""
    info = parse_bilibili(url)
    if not info or info.get("kind") != "short":
        return url
    req = urllib.request.Request(
        url,
        headers={"User-Agent": MOBILE_UA, "Referer": "https://www.bilibili.com/"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            final = resp.geturl()
    except Exception:
        return url
    return _strip_trailing(final) if final else url


def normalize_input(raw: str, *, resolve: bool = True) -> dict:
    """把用户输入规整成可直接交给 yt-dlp 的结果。

    返回 {"kind", "id", "part", "bilibili", "url"}；无法识别时抛 ValueError。
    resolve=False 时只做本地解析，不联网展开短链（接口层先做快速校验用）。
    """
    candidate = extract_candidate(raw)
    info = parse_bilibili(candidate)
    if info is None:
        scheme = urllib.parse.urlsplit(candidate).scheme.lower()
        if scheme not in ("http", "https"):
            raise ValueError("请粘贴 B 站视频链接或 http(s) 链接")
        return {"kind": "other", "id": "", "part": None, "bilibili": False, "url": candidate}
    if info["kind"] == "short" and resolve:
        final = resolve_short(info["url"])
        parsed = parse_bilibili(final)
        if parsed is not None and parsed["kind"] != "short":
            info = parsed
        else:
            info = {**info, "url": final}
    return info


# ---------------------------------------------------------------------------
# 扫码登录（Cookie 只落本机 data/bilibili_auth.json）
# ---------------------------------------------------------------------------

_AUTH_CACHE: dict = {"at": 0.0, "info": None}
_AUTH_TTL = 60.0
_SIGNIN_API = "https://passport.bilibili.com/x/passport-login/web/qrcode"
_NAV_API = "https://api.bilibili.com/x/web-interface/nav"
_COOKIE_KEYS = ("SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid")


def auth_file() -> Path:
    return runtime.DATA_DIR / "bilibili_auth.json"


def legacy_auth_files() -> list[Path]:
    """独立下载器（yutto-gui）保存的 Cookie，已登录过就直接复用。"""
    files: list[Path] = []
    appdata = os.environ.get("APPDATA")
    if appdata:
        files.append(Path(appdata) / "yutto-gui" / "auth.json")
    files.append(Path.home() / ".config" / "yutto-gui" / "auth.json")
    return files


def _read_auth_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if isinstance(data, dict):
        return data
    return {}


def _write_private_text(path: Path, text: str) -> None:
    """写入含 Cookie 的文件：POSIX 下创建即 0600，并收紧已存在文件的权限。

    Windows 没有等价的 0600 语义（ACL 由用户目录继承），这里只按默认权限写入，
    不调用 chmod，避免误导或引入平台差异。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = 0o600 if os.name == "posix" else 0o666
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
    if os.name == "posix":
        # 文件已存在时 O_CREAT 的 mode 不会改权限，这里再收紧一次。
        os.chmod(path, 0o600)


def load_auth() -> tuple[dict, str]:
    """返回 (auth 数据, 来源)。来源为 musicx / yutto-gui / 空。"""
    own = auth_file()
    if own.exists():
        data = _read_auth_json(own)
        if data.get("cookie"):
            return data, "musicx"
        if data.get("logged_out"):
            return {}, ""
    for path in legacy_auth_files():
        data = _read_auth_json(path)
        if data.get("cookie"):
            return data, "yutto-gui"
    return {}, ""


def save_auth(cookie: str, uname: str = "") -> None:
    path = auth_file()
    _write_private_text(
        path,
        json.dumps({"cookie": cookie, "uname": uname, "saved_at": time.time()}, ensure_ascii=False),
    )
    _AUTH_CACHE.update(at=time.time(), info=None)


def logout() -> None:
    # 记一个 tombstone：即使外部下载器里还有 Cookie，也按“已退出”处理
    path = auth_file()
    _write_private_text(
        path,
        json.dumps({"cookie": "", "logged_out": True, "saved_at": time.time()}),
    )
    _AUTH_CACHE.update(at=0.0, info=None)


def cookie_string() -> str:
    data, _ = load_auth()
    return str(data.get("cookie") or "")


def _http_json(url: str, headers: dict | None = None, timeout: float = 8.0) -> dict:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": UA,
            "Referer": "https://www.bilibili.com/",
            **(headers or {}),
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _nav_info(cookie: str) -> dict:
    data = _http_json(_NAV_API, {"Cookie": cookie}, timeout=6.0)
    d = data.get("data") or {}
    if d.get("isLogin"):
        return {
            "logged_in": True,
            "uname": d.get("uname") or "",
            "vip": bool(d.get("vipStatus")),
        }
    return {"logged_in": False, "code": data.get("code")}


def auth_status(force: bool = False) -> dict:
    """B 站登录态；结果缓存 60 秒。"""
    cached = _AUTH_CACHE.get("info")
    if not force and cached is not None and time.time() - _AUTH_CACHE["at"] < _AUTH_TTL:
        return dict(cached)
    data, source = load_auth()
    cookie = str(data.get("cookie") or "")
    if not cookie:
        info = {"logged_in": False, "uname": "", "vip": False, "source": ""}
    else:
        try:
            nav = _nav_info(cookie)
        except Exception:
            # 离线时保留本地登录态，下载阶段再暴露问题
            info = {
                "logged_in": True,
                "uname": data.get("uname") or "",
                "vip": False,
                "source": source,
                "verified": False,
            }
        else:
            if nav.get("logged_in"):
                info = {
                    "logged_in": True,
                    "uname": nav.get("uname") or data.get("uname") or "",
                    "vip": bool(nav.get("vip")),
                    "source": source,
                    "verified": True,
                }
            else:
                info = {
                    "logged_in": False,
                    "uname": "",
                    "vip": False,
                    "source": source,
                    "expired": True,
                }
    _AUTH_CACHE.update(at=time.time(), info=info)
    return dict(info)


def qr_generate() -> dict:
    try:
        data = _http_json(f"{_SIGNIN_API}/generate").get("data") or {}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"二维码获取失败: {exc}"}
    url = data.get("url") or ""
    key = data.get("qrcode_key") or ""
    if not url or not key:
        return {"ok": False, "error": "二维码获取失败"}
    try:
        import segno
    except ImportError:
        return {"ok": False, "error": "缺少 segno 二维码库，请重新运行 start.bat 安装依赖"}
    svg = segno.make(url, error="m").svg_inline(
        scale=5, dark="#12141a", light="#ffffff", border=1
    )
    return {"ok": True, "key": key, "svg": svg}


def qr_poll(key: str) -> dict:
    try:
        url = f"{_SIGNIN_API}/poll?qrcode_key=" + urllib.parse.quote(key)
        data = _http_json(url).get("data") or {}
    except Exception as exc:  # noqa: BLE001
        return {"code": -1, "message": f"轮询失败: {exc}"}
    code = data.get("code")
    if code == 0:
        raw_query = urllib.parse.urlparse(data.get("url") or "").query
        # 不能 unquote：SESSDATA 本身是百分号编码的，解码成逗号后 Cookie 会失效
        pairs: dict[str, str] = {}
        for item in raw_query.split("&"):
            if "=" in item:
                name, value = item.split("=", 1)
                pairs[name] = value
        cookie = "; ".join(f"{k}={pairs[k]}" for k in _COOKIE_KEYS if pairs.get(k))
        if not cookie:
            return {"code": -1, "message": "登录成功但未拿到 Cookie"}
        try:
            nav = _nav_info(cookie)
        except Exception as exc:  # noqa: BLE001
            return {"code": -1, "message": f"Cookie 校验失败: {exc}"}
        if not nav.get("logged_in"):
            return {"code": -1, "message": "Cookie 校验失败"}
        save_auth(cookie, nav.get("uname", ""))
        _AUTH_CACHE.update(
            at=time.time(),
            info={
                "logged_in": True,
                "uname": nav.get("uname", ""),
                "vip": bool(nav.get("vip")),
                "source": "musicx",
                "verified": True,
            },
        )
        return {"code": 0, "message": "登录成功", "uname": nav.get("uname", ""), "vip": bool(nav.get("vip"))}
    mapping = {86101: "等待扫码", 86090: "已扫码，请在手机上确认", 86038: "二维码已过期"}
    return {"code": code, "message": mapping.get(code, data.get("message") or "等待中")}


def write_cookie_file(cookie: str, directory: Path) -> Path:
    """把 Cookie 字符串写成 yt-dlp 能读的 Netscape cookie 文件。"""
    path = Path(directory) / "bilibili_cookies.txt"
    rows = ["# Netscape HTTP Cookie File", "# Generated by Musicx"]
    for item in cookie.split(";"):
        if "=" not in item:
            continue
        name, value = item.split("=", 1)
        name = name.strip()
        value = value.strip()
        if not name:
            continue
        rows.append(f".bilibili.com\tTRUE\t/\tTRUE\t0\t{name}\t{value}")
    _write_private_text(path, "\n".join(rows) + "\n")
    return path


# ---------------------------------------------------------------------------
# 常见失败翻译成人话
# ---------------------------------------------------------------------------

_ERROR_HINTS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"requested format is not available", re.I), "未找到可用的音轨（该视频可能需要登录或大会员）"),
    (re.compile(r"premium|大会员", re.I), "该视频需要大会员，请先扫码登录大会员账号后重试"),
    (re.compile(r"registered users|please log ?in|log ?in to|需要登录|not logged in", re.I), "该视频需要登录才能获取，请先扫码登录 B 站账号后重试"),
    (re.compile(r"region|your country|地区", re.I), "该视频在当前地区不可用"),
    (re.compile(r"not found|unavailable|不存在|已下架|已失效|404", re.I), "视频不存在或已下架"),
    (re.compile(r"timed? ?out|unable to download|connection|network|urlopen error", re.I), "网络请求失败，请检查网络后重试"),
]


def friendly_error(text: str) -> str:
    for pattern, message in _ERROR_HINTS:
        if pattern.search(text or ""):
            return message
    return ""
