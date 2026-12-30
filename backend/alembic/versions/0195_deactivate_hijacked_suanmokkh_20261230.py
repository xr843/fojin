"""Deactivate suanmokkh: its lapsed domain now redirects to a gambling site.

suanmokkh.org stopped resolving in late November 2026, was re-registered by someone else, and
since mid-December answers 301 to an online casino. No replacement address was announced, and
the same teacher's works are already listed under bia-buddhadasa (bia.or.th), so nothing is lost.

is_active=false retires it from the public catalog; base_url stays for the record (as in 0138).
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0195"
down_revision: str | None = "0194"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("UPDATE data_sources SET is_active = false WHERE code = 'suanmokkh'")


def downgrade() -> None:
    op.execute("UPDATE data_sources SET is_active = true WHERE code = 'suanmokkh'")
