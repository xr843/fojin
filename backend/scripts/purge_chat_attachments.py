#!/usr/bin/env python3
"""删除超过保留期限（30 天）的问答附件。每天由 cron 跑一次；有删不掉的以退出码 1 结束。

用法（在 fojin-backend 容器内，cwd /app）：
    python scripts/purge_chat_attachments.py --dry-run   # 只数，不删
    python scripts/purge_chat_attachments.py
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.config import settings
from app.database import async_session
from app.services.attachment_retention import purge_expired_attachments


async def main(dry_run: bool) -> int:
    async with async_session() as db:
        r = await purge_expired_attachments(db, Path(settings.upload_dir), dry_run=dry_run)
    print(
        f"attachments: expired {r.expired}, deleted {r.deleted}, failed {r.failed}, "
        f"{r.bytes_freed / 1e6:.1f} MB{' (dry run)' if dry_run else ''}"
    )
    return 1 if r.failed else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true")
    sys.exit(asyncio.run(main(parser.parse_args().dry_run)))
