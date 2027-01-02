"""Record who punctuated each CBETA text (from the TEI header's <punctuation>).

About three quarters of the 卍續藏 files carry machine-generated punctuation; readers could not tell.
Values: new (新式標點) / original (原書標點) / basic (基本句讀) / ai (AI 標點); NULL = unknown or mixed.
Filled by scripts/import_content.py and scripts/upgrade_cbeta_release.py.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0197"
down_revision: str | None = "0196"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("buddhist_texts", sa.Column("cbeta_punctuation", sa.String(10), nullable=True))


def downgrade() -> None:
    op.drop_column("buddhist_texts", "cbeta_punctuation")
