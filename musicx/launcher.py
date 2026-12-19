"""Interactive Windows launcher for the Musicx development server."""

from __future__ import annotations

import argparse
import getpass
import os
import secrets
import sys
from collections.abc import Callable, MutableMapping


class StartupCancelled(Exception):
    """Raised when a user declines an unsafe or incomplete startup choice."""


def _read_port(
    input_fn: Callable[[str], str],
    output_fn: Callable[[str], None],
    default: str,
) -> str:
    while True:
        value = input_fn(f"服务端口 [{default}]: ").strip() or default
        try:
            port = int(value)
        except ValueError:
            port = 0
        if 1 <= port <= 65535:
            return str(port)
        output_fn("端口必须是 1 到 65535 之间的整数。")


def _read_lan_password(
    password_fn: Callable[[str], str],
    output_fn: Callable[[str], None],
) -> str:
    while True:
        password = password_fn("访问密码（至少 12 位；留空自动生成）: ")
        if not password:
            password = secrets.token_urlsafe(24)
            output_fn("已生成一次性随机密码，请在浏览器认证框中使用：")
            output_fn(f"  用户名：musicx\n  密码：{password}")
            return password
        if len(password) < 12:
            output_fn("密码至少需要 12 个字符。")
            continue
        confirmation = password_fn("再次输入访问密码确认: ")
        if password == confirmation:
            return password
        output_fn("两次输入不一致，请重试。")


def configure_environment(
    input_fn: Callable[[str], str] | None = None,
    password_fn: Callable[[str], str] | None = None,
    output_fn: Callable[[str], None] | None = None,
    environ: MutableMapping[str, str] | None = None,
) -> None:
    input_fn = input_fn or input
    password_fn = password_fn or getpass.getpass
    output_fn = output_fn or print
    environ = environ if environ is not None else os.environ

    output_fn("Musicx 启动设置")
    output_fn("  1. 仅本机访问（推荐）")
    output_fn("  2. 局域网访问（需要密码；HTTP 未加密，仅限可信网络）")
    default_mode = "2" if environ.get("MUSICX_HOST") == "0.0.0.0" else "1"
    while True:
        mode = input_fn(f"访问范围 [{default_mode}]: ").strip() or default_mode
        if mode in {"1", "2"}:
            break
        output_fn("请输入 1 或 2。")

    if mode == "2":
        output_fn(
            "警告：局域网模式会开放 Musicx 的项目、素材和操作能力；"
            "密码通过未加密 HTTP 传输，不要用于公共网络或公网。"
        )
        if input_fn("确认只在可信局域网使用？[y/N]: ").strip().casefold() not in {
            "y",
            "yes",
        }:
            raise StartupCancelled

    current_port = environ.get("MUSICX_PORT") or environ.get("PORT") or "5000"
    try:
        if not 1 <= int(current_port) <= 65535:
            raise ValueError
    except ValueError:
        output_fn(f"忽略无效的端口设置 {current_port!r}，使用 5000。")
        current_port = "5000"
    environ["MUSICX_PORT"] = _read_port(input_fn, output_fn, current_port)

    browser_default = (
        "n"
        if environ.get("MUSICX_NO_BROWSER", "").casefold() in {"1", "true", "yes"}
        else "y"
    )
    while True:
        open_browser = (
            input_fn(f"启动后自动打开浏览器？[Y/n]: ").strip().casefold()
            or browser_default
        )
        if open_browser in {"y", "yes", "n", "no"}:
            break
        output_fn("请输入 y 或 n。")
    if open_browser in {"n", "no"}:
        environ["MUSICX_NO_BROWSER"] = "1"
    else:
        environ.pop("MUSICX_NO_BROWSER", None)

    if mode == "2":
        environ["MUSICX_HOST"] = "0.0.0.0"
        environ["MUSICX_ACCESS_PASSWORD"] = _read_lan_password(
            password_fn, output_fn
        )
    else:
        environ["MUSICX_HOST"] = "127.0.0.1"
        environ.pop("MUSICX_ACCESS_PASSWORD", None)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Start the Musicx local audio workstation.")
    parser.add_argument(
        "--non-interactive",
        action="store_true",
        help="skip the startup questions and use the configured environment",
    )
    args = parser.parse_args(argv)
    try:
        if sys.stdin.isatty() and not args.non_interactive:
            configure_environment()
        else:
            os.environ.setdefault("MUSICX_HOST", "127.0.0.1")
        import app

        app.run_server()
    except StartupCancelled:
        print("已取消启动。")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
