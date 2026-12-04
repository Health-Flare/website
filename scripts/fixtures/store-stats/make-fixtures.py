#!/usr/bin/env python3
"""Regenerates the Play stats fixtures in UTF-16LE, the encoding Google
actually writes: an FF FE BOM followed by UTF-16LE bytes. Run from the
fixtures directory after changing the fixture contents."""

from pathlib import Path

OVERVIEW = (
    "Date, Package name, Daily Device Installs, Daily Device Uninstalls, "
    "Daily Device Upgrades, Total User Installs, Daily User Installs, "
    "Daily User Uninstalls, Active Device Installs, Install events, "
    "Update events, Uninstall events\r\n"
    "2026-11-27,org.healthflare.app.healthflare,12,2,5,1180,11,3,780,720,6,2\r\n"
    "2026-11-28,org.healthflare.app.healthflare,14,1,6,1234,13,2,790,731,7,1\r\n"
)

LEGACY = (
    "Date, Package name, Daily Device Installs, Daily Device Uninstalls, "
    "Daily Device Upgrades\r\n"
    "2026-11-27,org.healthflare.app.healthflare,12,2,5\r\n"
    "2026-11-28,org.healthflare.app.healthflare,18,3,7\r\n"
)

here = Path(__file__).parent
(here / "play-installs-overview.csv").write_bytes(b"\xff\xfe" + OVERVIEW.encode("utf-16-le"))
(here / "play-installs-legacy.csv").write_bytes(b"\xff\xfe" + LEGACY.encode("utf-16-le"))
print("fixtures rewritten as UTF-16LE with FF FE BOM")
