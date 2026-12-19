"""Prefaces (序 / 敘) table.

parse_tei_xml keeps <cb:div type="xu"> out of the scripture body — folding the imperial preface
into 《心經》 had made retrieval quote the emperor as scripture — but nothing stored them, so about
1,480 works lost their prefaces altogether (3,756 of them, ~3M characters). Asked in ChatGPT what
「大窾」 in 《法華經大窾》 means, it quoted the author's own preface from another site; ours had none.

Additive only: a new table, filled by scripts/import_prefaces.py. Body text and every offset into
it are untouched.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0194"
down_revision: str | None = "0193"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "text_prefaces",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("text_id", sa.Integer(), sa.ForeignKey("buddhist_texts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("juan_num", sa.Integer(), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("char_count", sa.Integer(), nullable=False),
        sa.Column("line_ref", sa.String(20), nullable=True),
    )
    op.create_index("ix_text_prefaces_text_juan", "text_prefaces", ["text_id", "juan_num", "seq"])


def downgrade() -> None:
    op.drop_index("ix_text_prefaces_text_juan", table_name="text_prefaces")
    op.drop_table("text_prefaces")
