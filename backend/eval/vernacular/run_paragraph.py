"""逐段白话评测的生成步骤（判据见 GATE_PARAGRAPH.md）：对 sample_paragraph.jsonl 的每一块
调用与线上完全相同的函数——app.services.vernacular.call_llm(resolve_model(), build_user_message(...))，
即 /api/reader/vernacular 缓存未命中时走的那一步（不读写缓存、不计额度）。

并发 2，与前端全局并发上限一致，延迟按读者实际体验量。每段写一行、写完即 flush；
中途断了重跑同一命令会跳过已完成的段（按 id 续跑）。

需要平台 LLM key，只能在生产后端容器里跑（/app 即 backend 目录）：

    docker exec -w /app fojin-backend python -m eval.vernacular.run_paragraph \\
        eval/vernacular/sample_paragraph.jsonl /tmp/vern_para_out.jsonl

若本 PR 尚未部署（/app 里还没有这两个文件），先拷进容器 /tmp（容器 /tmp 不是挂载目录，
不会写进生产仓库工作区），再用 PYTHONPATH 跑：

    docker cp backend/eval/vernacular/run_paragraph.py fojin-backend:/tmp/run_paragraph.py
    docker cp backend/eval/vernacular/sample_paragraph.jsonl fojin-backend:/tmp/sample_paragraph.jsonl
    docker exec -w /app -e PYTHONPATH=/app fojin-backend python /tmp/run_paragraph.py \\
        /tmp/sample_paragraph.jsonl /tmp/vern_para_out.jsonl
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path

from app.services.vernacular import call_llm, resolve_model
from app.services.vernacular_prompt import PROMPT_VERSION, build_user_message

CONCURRENCY = 2  # 与 frontend/src/components/reader/vernacularQueue.ts 的 MAX_CONCURRENT 一致


async def run_chunk(sem: asyncio.Semaphore, model: str, sample: dict, chunk: dict) -> dict:
    msg = build_user_message(
        sentence=chunk["sentence"],
        title=sample["title"],
        translator=sample["translator"],
        before=chunk["before"],
        after=chunk["after"],
    )
    out: dict = {"sentence": chunk["sentence"]}
    async with sem:
        t0 = time.monotonic()
        try:
            translation, uncertain = await call_llm(model, msg)
            out.update(translation=translation, uncertain=uncertain)
        except Exception as e:  # 评测记录一切失败：LLMServiceError = 截断/空/非 JSON/HTTP 错
            out.update(translation="", uncertain=False, error=f"{type(e).__name__}: {e}"[:300])
        out["latency_s"] = round(time.monotonic() - t0, 2)
    return out


async def run_sample(sem: asyncio.Semaphore, model: str, sample: dict) -> dict:
    # 段内各块同时排队（前端是一段一段逐块请求，但全局只有 2 个名额，量到的单块延迟一致）
    chunks = await asyncio.gather(*(run_chunk(sem, model, sample, c) for c in sample["chunks"]))
    return {
        "id": sample["id"],
        "model": model,
        "prompt_version": PROMPT_VERSION,
        "translation": "".join(c["translation"] for c in chunks),
        "uncertain": any(c["uncertain"] for c in chunks),
        "failed_chunks": sum(1 for c in chunks if c.get("error")),
        "chunks": chunks,
    }


async def main(sample_path: str, out_path: str) -> None:
    samples = [json.loads(x) for x in Path(sample_path).read_text(encoding="utf-8").splitlines() if x.strip()]
    out = Path(out_path)
    done: set[str] = set()
    if out.exists():
        for line in out.read_text(encoding="utf-8").splitlines():
            if line.strip():
                done.add(json.loads(line)["id"])
    todo = [s for s in samples if s["id"] not in done]
    model = resolve_model()
    print(f"model={model} prompt={PROMPT_VERSION} 段={len(samples)} 已完成={len(done)} 待跑={len(todo)}", file=sys.stderr)
    sem = asyncio.Semaphore(CONCURRENCY)
    with out.open("a", encoding="utf-8") as f:
        for coro in asyncio.as_completed([run_sample(sem, model, s) for s in todo]):
            row = await coro
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
            f.flush()
            lat = max(c["latency_s"] for c in row["chunks"])
            print(f"{row['id']} 块={len(row['chunks'])} 失败={row['failed_chunks']} 最慢={lat}s", file=sys.stderr)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("用法: python -m eval.vernacular.run_paragraph <sample_paragraph.jsonl> <out.jsonl>")
    asyncio.run(main(sys.argv[1], sys.argv[2]))
