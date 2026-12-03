"""详细回答准备阶段计时（规划 + 主检索 + 并行子检索）。容器内：python -m eval.detail_prep_timing"""
import asyncio
import json
import time

from app.core.elasticsearch import init_es
from app.database import async_session
from app.services.chat import _resolve_llm_config, _short_llm_call
from app.services.deep_retrieval import retrieve_detail_context
from eval.run_eval import load_test_set


async def main() -> None:
    await init_es()
    api_url, api_key, _, _, _ = _resolve_llm_config(None)
    call = _short_llm_call(api_url, api_key, "deepseek-v4-pro", None)
    qs = load_test_set()["questions"][::9][:10]
    out = []
    for q in qs:
        t = time.monotonic()
        async with async_session() as db:
            sources, ctx = await retrieve_detail_context(db, q["question"], llm_call=call)
        out.append(round(time.monotonic() - t, 1))
        print(q["id"], out[-1], "秒", len(sources), "段", flush=True)
    print(json.dumps({"max": max(out), "median": sorted(out)[len(out) // 2]}))


asyncio.run(main())
