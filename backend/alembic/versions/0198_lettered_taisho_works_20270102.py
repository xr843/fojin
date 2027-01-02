"""Turn the two mislabelled empty catalogue rows T2012 and T1969 into T2012A and T1969A.

大正藏 No. 2012 is two works, 2012A 傳心法要 and 2012B 宛陵錄; No. 1969 is 1969A 樂邦文類 and 1969B
樂邦遺稿. The seed catalogue of 2026-03 listed the bare numbers under other titles (永嘉證道歌, really
T2014; 修華嚴奧旨妄盡還源觀, really T1876) and no text was ever attached, because the importer did not
recognise upper-case suffixes. The rows are kept (their URLs are public) and corrected; the text is
imported afterwards with import_cbeta_canons.py --works.

The knowledge graph pointed at them too: three 「cites」 edges whose evidence reads 「T47n1969Ap…」 are
about 樂邦文類, so that entity is renamed, and its wrong 「translated by 法藏 / 玄覺」 edge is dropped —
the entities of the real T1876 and T2014 already carry it.

Every step checks the wrong title first, so a database without these rows is left alone.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0198"
down_revision: str | None = "0197"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# (错的编号, 错的经名, 对的编号, 对的经名, 译著者, 朝代, 卷数)
ROWS = [
    ("T2012", "永嘉證道歌", "T2012A", "黃檗山斷際禪師傳心法要", "裴休集", "唐", 1),
    ("T1969", "修華嚴奧旨妄盡還源觀", "T1969A", "樂邦文類", "宗曉編", "宋", 5),
]


def upgrade() -> None:
    bind = op.get_bind()
    # CAST: asyncpg refuses a parameter used both as a varchar column value and as a text argument
    for old, wrong, new, title, author, dynasty, juans in ROWS:
        row = bind.execute(
            sa.text("""
                SELECT id FROM buddhist_texts b WHERE cbeta_id = CAST(:old AS varchar) AND title_zh = CAST(:wrong AS varchar)
                  AND NOT EXISTS (SELECT 1 FROM text_contents c WHERE c.text_id = b.id)
                  AND NOT EXISTS (SELECT 1 FROM buddhist_texts n WHERE n.cbeta_id = CAST(:new AS varchar))
            """),
            {"old": old, "wrong": wrong, "new": new},
        ).fetchone()
        if row is None:
            continue
        p = {"id": row[0], "old": old, "new": new, "wrong": wrong, "title": title}
        bind.execute(
            sa.text("""
                UPDATE buddhist_texts SET cbeta_id = CAST(:new AS varchar), taisho_id = CAST(:new AS varchar), title_zh = CAST(:title AS varchar),
                    translator = :author, dynasty = :dynasty, fascicle_count = :juans,
                    category = '大正藏', subcategory = '大正藏', cbeta_url = replace(cbeta_url, CAST(:old AS varchar), CAST(:new AS varchar))
                WHERE id = :id
            """),
            {**p, "author": author, "dynasty": dynasty, "juans": juans},
        )
        bind.execute(
            sa.text("""
                UPDATE text_identifiers SET source_uid = CAST(:new AS varchar), source_url = replace(source_url, CAST(:old AS varchar), CAST(:new AS varchar))
                WHERE text_id = :id AND source_uid = CAST(:old AS varchar)
            """),
            p,
        )
        bind.execute(  # 唯一一段检索片段是按错的经名生成的介绍，不是经文
            sa.text(
                "DELETE FROM text_embeddings WHERE text_id = :id AND chunk_text LIKE '《' || CAST(:wrong AS varchar) || '》%'"
            ),
            p,
        )
        bind.execute(
            sa.text("""
                UPDATE works SET title_primary = CAST(:title AS varchar), slug = lower(CAST(:new AS varchar))
                WHERE slug = lower(CAST(:old AS varchar)) AND title_primary = CAST(:wrong AS varchar)
                  AND NOT EXISTS (SELECT 1 FROM works w WHERE w.slug = lower(CAST(:new AS varchar)))
            """),
            p,
        )
        bind.execute(
            sa.text("""
                DELETE FROM kg_relations r USING kg_entities e
                WHERE r.object_id = e.id AND e.text_id = :id AND e.name_zh = CAST(:wrong AS varchar) AND r.predicate = 'translated'
            """),
            p,
        )
        bind.execute(
            sa.text(
                "UPDATE kg_entities SET name_zh = CAST(:title AS varchar),"
                " properties = CAST(replace(CAST(properties AS text), CAST(:old AS varchar), CAST(:new AS varchar)) AS json)"
                " WHERE text_id = :id AND name_zh = CAST(:wrong AS varchar)"
            ),
            p,
        )


def downgrade() -> None:
    """Nothing to restore: the previous labels were wrong."""
