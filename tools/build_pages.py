"""Build the self-contained GitHub Pages trial site under ``pages/``.

The trial site reuses the entire ``static/`` frontend verbatim (only absolute
URLs are rewritten to Pages-relative paths) and injects a browser-side API
shim so ``/api/*`` runs fully locally with Web Audio + IndexedDB.

Run from the repository root::

    python tools/build_pages.py
"""

from __future__ import annotations

import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "static"
PAGES = ROOT / "pages"
OUT_STATIC = PAGES / "static"

sys.path.insert(0, str(ROOT))
from musicx.audio.effects import OPERATIONS  # noqa: E402

OPERATIONS_JSON = json.dumps(
    [{"id": key, **definition} for key, definition in OPERATIONS.items()],
    ensure_ascii=False,
    separators=(",", ":"),
)


def copy_and_rewrite(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    text = src.read_text(encoding="utf-8")
    if src.suffix == ".css":
        # CSS lives at pages/static/css/, so ../assets/... reaches pages/static/assets/
        text = text.replace('url("/static/', 'url("../').replace("url('/static/", "url('../")
    elif src.suffix == ".js":
        text = text.replace('"/static/', '"./static/').replace("'/static/", "'./static/")
        text = text.replace('`/static/', '`./static/')
        text = text.replace('href="/tools', 'href="./tools.html')
        text = text.replace('window.open("/tools"', 'window.open("./tools.html"')
        text = text.replace('`/editor?project=', '`./index.html?project=')
        text = text.replace('"/projects"', '"./projects.html"')
        text = text.replace("window.location.href = '/'", "window.location.href = './index.html'")
    dst.write_text(text, encoding="utf-8", newline="\n")


def build_html(src: Path, name: str) -> None:
    text = src.read_text(encoding="utf-8")
    text = text.replace('"/static/', '"./static/')
    text = text.replace('href="/projects"', 'href="./projects.html"')
    text = text.replace('href="/tools"', 'href="./tools.html"')
    text = text.replace('href="/"', 'href="./index.html"')
    # Browser-side API shim must run before boot.js / any ES module.
    shim = '  <script src="./static/js/pages-shim.js"></script>\n'
    text = text.replace("</head>", shim + "</head>", 1)
    banner = (
        '  <div id="pagesDemoNotice" class="pages-demo-notice" role="status">'
        '<strong>浏览器试用版</strong> · 音频仅在本机浏览器处理，不上传服务器 · '
        '<a href="https://github.com/ZhangZhongGuo123/Musicx" target="_blank" rel="noopener">下载完整版</a>'
        '</div>\n'
    )
    text = text.replace("</body>", banner + "</body>", 1)
    text = text.replace("</head>", '  <link rel="stylesheet" href="./static/css/pages-demo.css">\n</head>', 1)
    (PAGES / name).write_text(text, encoding="utf-8", newline="\n")


def main() -> None:
    if OUT_STATIC.exists():
        shutil.rmtree(OUT_STATIC)
    OUT_STATIC.mkdir(parents=True, exist_ok=True)
    for path in sorted(STATIC.rglob("*")):
        rel = path.relative_to(STATIC)
        if path.is_dir():
            (OUT_STATIC / rel).mkdir(parents=True, exist_ok=True)
            continue
        if rel.parts[0] == "js" and rel.name == "pages-shim.js":
            continue
        if path.suffix == ".html":
            continue  # entry HTML files are generated at pages/ root
        if path.suffix in {".js", ".css"}:
            copy_and_rewrite(path, OUT_STATIC / rel)
        elif path.suffix == ".svg":
            # Pages 特供版不夹带主项目 SVG 中的彩蛋注释；注释不影响图标渲染。
            text = path.read_text(encoding="utf-8")
            text = re.sub(r"<!--\s*it-w:.*?-->", "", text, flags=re.S)
            (OUT_STATIC / rel).write_text(text, encoding="utf-8", newline="\n")
        else:
            shutil.copy2(path, OUT_STATIC / rel)

    shim_src = OUT_STATIC / "js" / "pages-shim.js"
    shim = (ROOT / "tools" / "pages-shim.js").read_text(encoding="utf-8")
    shim = shim.replace("/*__OPERATIONS_JSON__*/[]", OPERATIONS_JSON)
    shim_src.write_text(shim, encoding="utf-8", newline="\n")

    demo_css = ROOT / "tools" / "pages-demo.css"
    shutil.copy2(demo_css, OUT_STATIC / "css" / "pages-demo.css")

    for name in ("index.html", "projects.html", "setup.html", "tools.html"):
        build_html(STATIC / name, name)

    # GitHub Pages serves /pages as site root when configured; .nojekyll keeps
    # dotfiles and avoids Jekyll rewriting relative asset URLs.
    (PAGES / ".nojekyll").write_text("", encoding="utf-8")
    print(f"Pages site built: {PAGES} ({sum(1 for _ in PAGES.rglob('*'))} entries)")


if __name__ == "__main__":
    main()
