"""附件到期清理：删文件也删记录；删不掉的留着下次再试；绝不碰上传目录以外的文件。"""
from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.dialects import postgresql

from app.services.attachment_retention import ATTACHMENT_RETENTION_DAYS, purge_expired_attachments

NOW = datetime(2027, 1, 7, tzinfo=UTC)


def _db(rows):
    result = MagicMock()
    result.all.return_value = rows
    db = AsyncMock()
    db.execute = AsyncMock(return_value=result)
    return db


def _row(id_, path, size=10):
    return SimpleNamespace(id=id_, storage_path=str(path), size_bytes=size)


def _deleted_ids(db):
    stmt = db.execute.await_args_list[1].args[0].compile(dialect=postgresql.dialect())
    return next(iter(stmt.params.values()))


@pytest.mark.anyio
async def test_deletes_file_and_row_and_tolerates_a_missing_file(tmp_path):
    f = tmp_path / "a.txt"
    f.write_text("x")
    db = _db([_row(1, f), _row(2, tmp_path / "gone.txt")])
    r = await purge_expired_attachments(db, tmp_path, now=NOW)
    assert not f.exists()
    assert (r.expired, r.deleted, r.failed, r.bytes_freed) == (2, 2, 0, 20)
    assert _deleted_ids(db) == [1, 2]
    db.commit.assert_awaited_once()


@pytest.mark.anyio
async def test_only_asks_for_rows_past_the_retention_period(tmp_path):
    db = _db([])
    await purge_expired_attachments(db, tmp_path, now=NOW)
    stmt = db.execute.await_args_list[0].args[0].compile(dialect=postgresql.dialect())
    assert "created_at <" in str(stmt)
    assert datetime(2026, 12, 8, tzinfo=UTC) in stmt.params.values()
    db.commit.assert_not_awaited()


@pytest.mark.anyio
async def test_never_touches_files_outside_the_upload_dir(tmp_path):
    uploads = tmp_path / "chat"
    uploads.mkdir()
    outside = tmp_path / "keep.txt"
    outside.write_text("x")
    db = _db([_row(1, outside), _row(2, uploads / ".." / "keep.txt")])
    r = await purge_expired_attachments(db, uploads, now=NOW)
    assert outside.exists()
    assert (r.deleted, r.failed) == (0, 2)
    assert db.execute.await_count == 1  # 没有发出删除


@pytest.mark.anyio
async def test_keeps_the_row_when_the_file_cannot_be_deleted(tmp_path, monkeypatch):
    f = tmp_path / "a.txt"
    f.write_text("x")
    monkeypatch.setattr(Path, "unlink", MagicMock(side_effect=PermissionError()))
    db = _db([_row(1, f)])
    r = await purge_expired_attachments(db, tmp_path, now=NOW)
    assert (r.deleted, r.failed) == (0, 1)
    db.commit.assert_not_awaited()


@pytest.mark.anyio
async def test_refuses_to_run_when_the_upload_dir_is_missing(tmp_path):
    db = _db([_row(1, tmp_path / "nope" / "a.txt")])
    with pytest.raises(FileNotFoundError):
        await purge_expired_attachments(db, tmp_path / "nope", now=NOW)
    db.execute.assert_not_awaited()


@pytest.mark.anyio
async def test_dry_run_deletes_nothing(tmp_path):
    f = tmp_path / "a.txt"
    f.write_text("x")
    db = _db([_row(1, f)])
    r = await purge_expired_attachments(db, tmp_path, now=NOW, dry_run=True)
    assert f.exists() and (r.expired, r.deleted) == (1, 0)
    assert db.execute.await_count == 1


def test_the_privacy_page_promises_the_same_period():
    root = Path(__file__).resolve().parents[2] / "frontend/src/content/privacyLocales"
    if not root.exists():
        pytest.skip("frontend not checked out")
    for name, phrase in (("zh", "{} 天后自动删除"), ("zh-Hant", "{} 天後自動刪除"), ("en", "after {} days")):
        text = json.dumps(json.loads((root / f"{name}.json").read_text(encoding="utf-8")), ensure_ascii=False)
        assert phrase.format(ATTACHMENT_RETENTION_DAYS) in text
