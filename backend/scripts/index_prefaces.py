"""把序、敘（text_prefaces）写进全文检索索引：每卷文档加一个 prefaces 字段。

做法与夹注（index_inline_notes.py）相同：正文 content 字段不动；先加字段映射，再按卷部分更新文档
（_id = {text_id}_{juan}_lzh）。幂等：重跑覆盖。没有序的卷不动。检索规则见 services/search.py
``_side_recall_clauses``：只补漏，不改正文命中的排序。

Usage（一次性容器里跑）：
    python scripts/index_prefaces.py            # 全部
    python scripts/index_prefaces.py --work X0614
"""

import argparse
import asyncio
import os
import sys

from elasticsearch.helpers import async_bulk
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.config import settings
from app.core.elasticsearch import CONTENT_INDEX_NAME, CONTENT_INDEX_SETTINGS, init_es

PREFACES_MAPPING = CONTENT_INDEX_SETTINGS["mappings"]["properties"]["prefaces"]


async def main() -> None:
    parser = argparse.ArgumentParser(description="Index prefaces into the content search index")
    parser.add_argument("--work", type=str, help="Single work (cbeta_id)")
    args = parser.parse_args()

    es = (await init_es()).options(request_timeout=120, retry_on_timeout=True, max_retries=3)
    await es.indices.put_mapping(index=CONTENT_INDEX_NAME, properties={"prefaces": PREFACES_MAPPING})

    engine = create_async_engine(settings.database_url)
    sql = """
        select n.text_id, n.juan_num, string_agg(n.title || chr(10) || n.content, '　' order by n.seq)
        from text_prefaces n join buddhist_texts b on b.id = n.text_id
        {where}
        group by n.text_id, n.juan_num order by n.text_id, n.juan_num
    """.format(where="where b.cbeta_id = :w" if args.work else "")
    async with engine.connect() as conn:
        rows = (await conn.execute(text(sql), {"w": args.work} if args.work else {})).all()
    await engine.dispose()

    def actions():
        for tid, jn, body in rows:
            yield {"_op_type": "update", "_index": CONTENT_INDEX_NAME, "_id": f"{tid}_{jn}_lzh", "doc": {"prefaces": body}}

    ok, errors = await async_bulk(es, actions(), raise_on_error=False, chunk_size=200)
    missing = sum(1 for e in errors if e.get("update", {}).get("status") == 404)
    print(f"juans with prefaces: {len(rows)}; updated: {ok}; not in index (front matter etc.): {missing}; "
          f"other errors: {len(errors) - missing}")  # fmt: skip
    for e in [e for e in errors if e.get("update", {}).get("status") != 404][:5]:
        print(e)
    await es.close()


if __name__ == "__main__":
    asyncio.run(main())
