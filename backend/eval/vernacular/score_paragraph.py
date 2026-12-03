"""逐段白话评测计分（判据见 GATE_PARAGRAPH.md），只读文件、不调模型：

    python -m eval.vernacular.score_paragraph eval/vernacular/sample_paragraph.jsonl \\
        /tmp/vern_para_out.jsonl eval/vernacular/judge_paragraph/

judge 目录里需要 result1.json … result4.json；复核结论放 review.json（可缺省）：
    {"T1558-1": {"severe": true, "note": "逐条对照原文后的结论"}}
任一裁判判「严重」的段都要进 review.json；没复核的按「严重」计（宁严勿宽）。
"""

from __future__ import annotations

import json
import math
import statistics
import sys
from pathlib import Path

N_JUDGES = 4
MIN_VALID = 36
GATE_SEVERE = 1
GATE_P95_S = 3.0


def p95(xs: list[float]) -> float:
    s = sorted(xs)
    return s[max(0, math.ceil(0.95 * len(s)) - 1)]


def main(sample_path: str, out_path: str, judge_dir: str) -> int:
    ids = [json.loads(x)["id"] for x in Path(sample_path).read_text(encoding="utf-8").splitlines() if x.strip()]
    outs = {r["id"]: r for r in (json.loads(x) for x in Path(out_path).read_text(encoding="utf-8").splitlines() if x.strip())}
    jd = Path(judge_dir)
    results = []
    for j in range(1, N_JUDGES + 1):
        rows = json.loads((jd / f"result{j}.json").read_text(encoding="utf-8"))
        results.append({r["id"]: r["grade"] for r in rows})
    review_path = jd / "review.json"
    review = json.loads(review_path.read_text(encoding="utf-8")) if review_path.exists() else {}

    chunks = [c for i in ids if i in outs for c in outs[i]["chunks"]]
    broken = [c for c in chunks if c.get("error") or not c.get("translation")]
    valid = [i for i in ids if i in outs and outs[i]["failed_chunks"] == 0 and all(i in r for r in results)]
    flagged = [i for i in valid if any(r[i] == "严重" for r in results)]
    severe = [i for i in flagged if review.get(i, {}).get("severe", True)]
    unreviewed = [i for i in flagged if i not in review]
    lat = [c["latency_s"] for c in chunks if not c.get("error")]

    print(f"有效段 {len(valid)}/{len(ids)}（下限 {MIN_VALID}）  块 {len(chunks)}  失败块 {len(broken)}")
    for j, r in enumerate(results, 1):
        g = [r.get(i) for i in valid]
        print(f"裁判{j}: 严重 {g.count('严重')} 轻微 {g.count('轻微')} 无误 {g.count('无误')}")
    print(f"至少一个裁判判严重: {len(flagged)} {flagged}")
    print(f"复核后严重: {len(severe)} {severe}" + (f"  ⚠️ 未复核按严重计: {unreviewed}" if unreviewed else ""))
    if lat:
        print(f"单块延迟 中位 {statistics.median(lat):.2f}s  p95 {p95(lat):.2f}s  最慢 {max(lat):.2f}s")
    attempts = [c["attempts"] for c in chunks if "attempts" in c]  # 第二轮（para-v2）起才有
    if attempts:
        retried = sum(1 for a in attempts if a > 1)
        print(f"重试过的块: {retried}/{len(attempts)}（延迟已含重试）")
        for c in chunks:
            if c.get("reasons"):
                print(f"  两次都不合格: {c['sentence'][:30]}… {c['reasons']}")
    uncertain = sum(1 for i in valid if outs[i]["uncertain"])
    print(f"uncertain 段: {uncertain}（不计入门槛，只记录）")

    passed = len(valid) >= MIN_VALID and not broken and len(severe) <= GATE_SEVERE and lat and p95(lat) <= GATE_P95_S
    if len(valid) < MIN_VALID:
        print("❌ 有效样本不足，本次评测作废重跑")
    print("✅ 过门" if passed else "❌ 不过门")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1], sys.argv[2], sys.argv[3]))
