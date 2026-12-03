"""逐段白话评测的生成步骤（判据见 GATE_PARAGRAPH.md）。

第二轮起调用与线上 paragraph 模式完全相同的函数——
app.services.vernacular.call_llm_paragraph(model, sentences=split_sentences(块), ...)，
即 /api/reader/vernacular?mode=paragraph 缓存未命中时走的那一步：提示词 para-v2、逐句 JSON、
句数/空句/过短校验、不合格重试一次、仍不合格报错（不读写缓存、不计额度）。
每块记录尝试次数 attempts（1 = 一次过，2 = 重试过）与失败原因；latency_s 是含重试的总时长。

并发 2，与前端全局并发上限一致，延迟按读者实际体验量。每段写一行、写完即 flush；
中途断了重跑同一命令会跳过已完成的段（按 id 续跑）。

    python -m eval.vernacular.run_paragraph <sample.jsonl> <out.jsonl> [--model 模型名]

--model 不给就用线上配置 resolve_model("paragraph")（settings.vernacular_paragraph_model，空则 vernacular_model）。思考一律关闭（与线上相同）。

需要平台 LLM key，只能在生产后端容器里跑。本 PR 未部署时，容器里的 app/ 还是旧代码，
所以要把本 PR 的 vernacular.py / vernacular_prompt.py 一起拷进容器 /tmp 的独立目录，
用 PYTHONPATH 让它们盖过 /app 里的旧版（容器 /tmp 不是挂载目录，不会写进生产仓库工作区）。
完整命令见 GATE_PARAGRAPH.md「第二轮判据 · 怎么跑」。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path

from app.services.vernacular import ParagraphVernacularError, call_llm_paragraph, resolve_model, split_sentences
from app.services.vernacular_prompt import PARAGRAPH_PROMPT_VERSION

CONCURRENCY = 2  # 与 frontend/src/components/reader/vernacularQueue.ts 的 MAX_CONCURRENT 一致


async def run_chunk(sem: asyncio.Semaphore, model: str, sample: dict, chunk: dict) -> dict:
    sentences = split_sentences(chunk["sentence"])
    out: dict = {"sentence": chunk["sentence"], "source_sentences": sentences}
    async with sem:
        t0 = time.monotonic()
        try:
            vern, uncertain, attempts = await call_llm_paragraph(
                model,
                sentences=sentences,
                title=sample["title"],
                translator=sample["translator"],
                before=chunk["before"],
                after=chunk["after"],
            )
            out.update(translation="".join(vern), sentences=vern, uncertain=uncertain, attempts=attempts)
        except ParagraphVernacularError as e:  # 两次都不合格：读者看到「白话暂不可用 · 重试」
            out.update(translation="", uncertain=False, attempts=len(e.reasons), reasons=e.reasons, error="incomplete")
        except Exception as e:  # 其他一切失败（如未配置 key）也记下
            out.update(translation="", uncertain=False, attempts=0, error=f"{type(e).__name__}: {e}"[:300])
        out["latency_s"] = round(time.monotonic() - t0, 2)  # 含重试
    return out


async def run_sample(sem: asyncio.Semaphore, model: str, sample: dict) -> dict:
    # 段内各块同时排队（前端是一段一段逐块请求，但全局只有 2 个名额，量到的单块延迟一致）
    chunks = await asyncio.gather(*(run_chunk(sem, model, sample, c) for c in sample["chunks"]))
    return {
        "id": sample["id"],
        "model": model,
        "prompt_version": PARAGRAPH_PROMPT_VERSION,
        "translation": "".join(c["translation"] for c in chunks),
        "uncertain": any(c["uncertain"] for c in chunks),
        "failed_chunks": sum(1 for c in chunks if c.get("error")),
        "retried_chunks": sum(1 for c in chunks if c.get("attempts", 0) > 1),
        "chunks": chunks,
    }


async def main(sample_path: str, out_path: str, model: str | None) -> None:
    samples = [json.loads(x) for x in Path(sample_path).read_text(encoding="utf-8").splitlines() if x.strip()]
    out = Path(out_path)
    done: set[str] = set()
    if out.exists():
        for line in out.read_text(encoding="utf-8").splitlines():
            if line.strip():
                done.add(json.loads(line)["id"])
    todo = [s for s in samples if s["id"] not in done]
    model = model or resolve_model("paragraph")
    print(
        f"model={model} prompt={PARAGRAPH_PROMPT_VERSION} 段={len(samples)} 已完成={len(done)} 待跑={len(todo)}",
        file=sys.stderr,
    )
    sem = asyncio.Semaphore(CONCURRENCY)
    with out.open("a", encoding="utf-8") as f:
        for coro in asyncio.as_completed([run_sample(sem, model, s) for s in todo]):
            row = await coro
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
            f.flush()
            lat = max(c["latency_s"] for c in row["chunks"])
            print(
                f"{row['id']} 块={len(row['chunks'])} 重试={row['retried_chunks']} 失败={row['failed_chunks']} 最慢={lat}s",
                file=sys.stderr,
            )


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("sample")
    ap.add_argument("out")
    ap.add_argument("--model", default=None, help="臂所用模型；不给 = 线上逐段配置")
    a = ap.parse_args()
    asyncio.run(main(a.sample, a.out, a.model))
