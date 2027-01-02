"""Record which CBETA release each CBETA text was imported from.

CBETA ships three releases a year and asks redistributors to state the version; until now the
database did not know it. Established 2027-01-02 by comparing every stored juan with the official
xml-p5 tags (file hashes, then parsed text): T/X came from 2025.R3 (13,286 of 13,293 juans
identical character for character), the other canons from 2026.R2 (all 1,108 works identical), and
the works listed below were re-imported or first imported from 2026.R3 in December 2026.

Texts from other sources, and CBETA catalogue entries without content, stay NULL.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0196"
down_revision: str | None = "0195"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

FROM_2026_R3 = """
    G2352 G2379 G2380 G2381 G2382 G2383 G2384 G2385 G2388 T2001 T2003 T2004 T2005 T2006 T2009 T2010
    T2011 T2013 T2014 T2016 T2021 T2022 T2023 T2024 T2025 T2026 T2027 T2028 T2029 T2030 T2031 T2032
    T2033 T2034 T2035 T2036 T2037 T2038 T2039 T2040 T2041 T2042 T2043 T2044 T2045 T2046 T2047a
    T2047b T2048 T2049 T2050 T2051 T2052 T2054 T2055 T2056 T2057 T2058 T2060 T2062 T2063 T2064 T2065
    X0256 X0258 X0260 X0264 X0281 X0282 X0284 X0286 X0289 X0297 X0357 X0370 X0374 X0447 X0641 X1192
    X1196 X1197 X1198 X1202 X1204 X1205 X1207 X1313 X1344 X1361 X1369 X1375 X1524 X1530 X1571 X1601
    X1630 X1633 X1634 X1635 X1636 X1668
""".split()


def upgrade() -> None:
    op.add_column("buddhist_texts", sa.Column("cbeta_release", sa.String(10), nullable=True))
    op.get_bind().execute(
        sa.text("""
            UPDATE buddhist_texts SET cbeta_release = CASE
                WHEN cbeta_id = ANY(:r3) THEN '2026.R3'
                WHEN cbeta_id ~ '^[TX][0-9]' THEN '2025.R3'
                ELSE '2026.R2'
            END
            WHERE has_content AND source_id = (SELECT id FROM data_sources WHERE code = 'cbeta')
        """),
        {"r3": FROM_2026_R3},
    )


def downgrade() -> None:
    op.drop_column("buddhist_texts", "cbeta_release")
