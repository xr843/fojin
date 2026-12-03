"""给配对评测的答案按线上同一套逻辑重算逐字保真：分片没命中时，回查所引整卷（quote_fulljuan）。

为什么：eval.faithfulness 只拿检索片段比对，线上 verify_quoted_content 还会带 full_juan_check
回查整卷。「深答」臂给模型补读了片段前后的原文，模型引到补读部分时旧口径会误判为非逐字（12-03）。
用法：PAIR_RAG_CHUNKS/PAIR_EXPAND 设成与该臂相同，python -m eval.rescore_fulljuan <tag>
"""
import asyncio
import os
import sys

from eval.model_pair_eval import _load


async def main(tag: str) -> None:
    from app.core.elasticsearch import init_es
    from app.database import async_session
    from app.services.citation_guard import enforce_citation_whitelist
    from app.services.quote_fulljuan import load_full_juan_check
    from app.services.quote_verifier import count_checked_quotes, juans_to_recheck, verify_quoted_content
    from app.services.rag_retrieval import retrieve_rag_context

    await init_es()
    chunks = int(os.environ.get("PAIR_RAG_CHUNKS", "0")) or None
    expand = int(os.environ.get("PAIR_EXPAND", "0"))
    rows = _load(tag)
    tot_q = old_bad = new_bad = 0
    for r in rows.values():
        ans = r.get("answer") or ""
        if not ans:
            continue
        async with async_session() as db:
            sources, _ = await retrieve_rag_context(db, r["question"], max_chunks=chunks, expand_chars=expand)
            corrected, _ = enforce_citation_whitelist(ans, sources)
            n = count_checked_quotes(corrected, sources)
            _, m_old = verify_quoted_content(corrected, sources)
            fj = await load_full_juan_check(db, juans_to_recheck(corrected, sources))
            _, m_new = verify_quoted_content(corrected, sources, full_juan_check=fj)
        tot_q += n
        old_bad += len(m_old)
        new_bad += len(m_new)
    print(f"{tag}：核对引文 {tot_q} 条；只比片段 逐字 {tot_q - old_bad}/{tot_q}={(tot_q - old_bad) / max(tot_q, 1):.1%}；"
          f"线上口径（回查整卷）逐字 {tot_q - new_bad}/{tot_q}={(tot_q - new_bad) / max(tot_q, 1):.1%}")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
