"""Sandbox entrypoint: Lantern Momentum (predicted-stocks-race-01).

The make.fun sandbox is network-isolated and secret-free; its only job is
to hand the bind-by-receipt file to the scorer. Live trading happens on
the entrant's own machine via node/bot.mjs. This module therefore does
exactly one thing, deterministically: copy PREDICTED.json from the repo
root (/bot) to /output/PREDICTED.json, byte for byte.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

MAX_BIND_BYTES = 16_384  # scorer hard gate: bind_file size ceiling


def main() -> int:
    bot_dir = Path(os.environ.get("MAKEFUN_BOT_DIR", "/bot"))
    output_dir = Path(os.environ.get("MAKEFUN_OUTPUT_DIR", "/output"))
    src = bot_dir / "PREDICTED.json"
    dst = output_dir / "PREDICTED.json"
    if not src.is_file():
        print(f"missing bind file: {src}", file=sys.stderr)
        return 1
    raw = src.read_bytes()
    if len(raw) > MAX_BIND_BYTES:
        print(f"bind file too large: {len(raw)} > {MAX_BIND_BYTES}", file=sys.stderr)
        return 1
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        print(f"bind file is not valid UTF-8 JSON: {exc}", file=sys.stderr)
        return 1
    if not isinstance(doc, dict) or "order" not in doc or "receipt" not in doc:
        print("bind file must hold order and receipt objects", file=sys.stderr)
        return 1
    output_dir.mkdir(parents=True, exist_ok=True)
    # Write via a temp sibling then rename, so a killed run can never
    # leave a truncated bind file for the scorer to read.
    tmp = output_dir / ".PREDICTED.json.tmp"
    tmp.write_bytes(raw)
    os.replace(tmp, dst)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
