"""问答附件的保留期限：到期后删掉文件和提取出的文字。

隐私说明（frontend/src/content/privacyLocales）写明附件保留 30 天。附件只在上传后的那一次
提问里用到（答成后 ``consumed_at`` 使它不能再用），对话里也只存提问原文，所以删掉不影响旧对话。
改期限要连同隐私说明一起改。
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.chat import ChatAttachment

logger = logging.getLogger(__name__)

ATTACHMENT_RETENTION_DAYS = 30


@dataclass
class PurgeResult:
    expired: int = 0
    deleted: int = 0
    failed: int = 0
    bytes_freed: int = 0


async def purge_expired_attachments(
    db: AsyncSession, upload_dir: Path, *, now: datetime | None = None, dry_run: bool = False
) -> PurgeResult:
    """删除超过保留期限的附件。先删文件再删记录：文件没删成就留着记录，下次再试，
    免得磁盘上剩下谁也不知道的文件。只动 ``upload_dir`` 里的文件。

    目录不在（例如数据盘没挂上）就报错：否则每个文件都会被当成「早就删了」，只删掉记录。"""
    if not upload_dir.is_dir():
        raise FileNotFoundError(f"upload dir missing: {upload_dir}")
    cutoff = (now or datetime.now(UTC)) - timedelta(days=ATTACHMENT_RETENTION_DAYS)
    rows = (
        await db.execute(
            select(ChatAttachment.id, ChatAttachment.storage_path, ChatAttachment.size_bytes)
            .where(ChatAttachment.created_at < cutoff)
            .order_by(ChatAttachment.id)
        )
    ).all()
    result = PurgeResult(expired=len(rows))
    if dry_run:
        result.bytes_freed = sum(r.size_bytes or 0 for r in rows)
        return result

    root = upload_dir.resolve()
    done: list[int] = []
    for row in rows:
        path = Path(row.storage_path).resolve()
        if path.parent != root:
            logger.warning("attachment %s: stored outside the upload dir, left alone", row.id)
            result.failed += 1
            continue
        try:
            path.unlink(missing_ok=True)
        except OSError as exc:
            logger.warning("attachment %s: file not deleted (%s)", row.id, exc.__class__.__name__)
            result.failed += 1
            continue
        done.append(row.id)
        result.bytes_freed += row.size_bytes or 0
    if done:
        await db.execute(delete(ChatAttachment).where(ChatAttachment.id.in_(done)))
        await db.commit()
    result.deleted = len(done)
    return result
