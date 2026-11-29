"""逐段白话盲评包（判据见 GATE_PARAGRAPH.md）：4 个裁判各拿全部 40 段、各自乱序，
看不到模型名、uncertain 标记与切块边界。裁判彼此独立，不看别人的结果。

    python -m eval.vernacular.make_judge_packets_paragraph \\
        eval/vernacular/sample_paragraph.jsonl /tmp/vern_para_out.jsonl eval/vernacular/judge_paragraph/

每个裁判输出 resultN.json：[{"id": "...", "grade": "严重|轻微|无误", "reason": "..."}]
"""

from __future__ import annotations

import json
import random
import sys
from pathlib import Path

N_JUDGES = 4


def main(sample_path: str, out_path: str, outdir: str) -> None:
    samples = [json.loads(x) for x in Path(sample_path).read_text(encoding="utf-8").splitlines() if x.strip()]
    outs = {}
    for x in Path(out_path).read_text(encoding="utf-8").splitlines():
        if x.strip():
            r = json.loads(x)
            outs[r["id"]] = r
    items = [
        {
            "id": s["id"],
            "经名": f"《{s['title']}》{s['translator'] or ''}",
            "前文": s["before"],
            "原段": s["paragraph"],
            "后文": s["after"],
            "白话": (outs.get(s["id"], {}).get("translation") or "（空）"),
        }
        for s in samples
    ]
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    for j in range(N_JUDGES):
        order = items[:]
        random.Random(20261129 + j).shuffle(order)
        (out / f"packet{j + 1}.json").write_text(json.dumps(order, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3])
