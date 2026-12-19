"""Local-host and same-origin checks for the Flask application."""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlsplit


def _local_hostnames() -> set[str]:
    hosts = {"localhost", socket.gethostname().casefold(), socket.getfqdn().casefold()}
    hosts.update({"127.0.0.1", "::1"})
    try:
        addresses = socket.getaddrinfo(socket.gethostname(), None)
    except OSError:
        addresses = []
    for address in addresses:
        hosts.add(address[4][0].split("%", 1)[0].casefold())
    return hosts


_LOCAL_HOSTS = _local_hostnames()


def is_local_host(host_header: str) -> bool:
    try:
        hostname = urlsplit(f"//{host_header}").hostname
    except ValueError:
        return False
    if not hostname:
        return False
    normalized = hostname.rstrip(".").casefold()
    if normalized in _LOCAL_HOSTS:
        return True
    try:
        address = ipaddress.ip_address(normalized.split("%", 1)[0])
    except ValueError:
        return False
    return address.is_loopback or address.compressed.casefold() in _LOCAL_HOSTS


def is_same_origin(origin: str, request_url: str) -> bool:
    try:
        source = urlsplit(origin)
        target = urlsplit(request_url)
        source_port = source.port or (443 if source.scheme == "https" else 80)
        target_port = target.port or (443 if target.scheme == "https" else 80)
    except ValueError:
        return False
    if (
        source.username
        or source.password
        or source.path not in {"", "/"}
        or source.query
        or source.fragment
        or not source.hostname
        or not target.hostname
    ):
        return False
    return (
        source.scheme.casefold() == target.scheme.casefold()
        and source.hostname.rstrip(".").casefold()
        == target.hostname.rstrip(".").casefold()
        and source_port == target_port
    )
