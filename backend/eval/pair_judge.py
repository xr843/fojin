"""两臂答案盲评（12-03「深答」实验）：同题两份答案随机排成 A/B，判官不知道哪份是哪臂。

判据（预先写死，评前不改）：准确（有无事实或出处错误，最重）→ 依据（是否引到切题的原典、出处可核）
→ 切题完整（是否答全问题要点）→ 清晰。长不等于好：同样准确时，冗长重复算缺点。
逐字保真、卷号准确率另由 model_pair_eval report 确定性计算，不靠判官。

用法（生产容器内）：
    python -m eval.pair_judge arm-base arm-deep [判官模型，默认 deepseek-v4-pro]
结果写 /data/eval-pair/judge-<a>-vs-<b>.jsonl（非默认判官加后缀 -<判官模型>），重跑跳过已判的题。
"""
import asyncio
import json
import os
import random
import sys

from eval.model_pair_eval import OUT_DIR, _load

PROMPT = """你是佛学文献与佛教义理方面的严格评审。下面是同一个问题的两份回答 A 和 B（顺序随机）。
请按以下优先级比较，先看前一项，前一项相当再看后一项：
1. 准确：有没有事实错误、张冠李戴、引文与出处对不上、编造经文（最重要，一处硬伤就足以判负）；
2. 依据：是否引用了切题的原典原文并给出可核对的出处；
3. 切题完整：是否答全了问题真正问的内容；
4. 清晰：结构与表达是否清楚。长不等于好：内容相当时，冗长、重复、离题算缺点。

只输出一个 JSON：{"winner":"A"|"B"|"tie","errors_A":["…"],"errors_B":["…"],"reason":"一句话"}

【问题】{q}

【回答 A】
{a}

【回答 B】
{b}
"""


def _question_with_prior(q: dict) -> str:
    """追问要连着此前一问一答的开头给判官，否则「他为什么西行」无从评判。"""
    prior = q.get("prior") or []
    if not prior:
        return q["question"]
    head = "\n".join(("读者：" if m["role"] == "user" else "此前回答：") + m["content"] for m in prior)
    return f"（此前对话节选）\n{head}\n（本次提问）\n{q['question']}"


async def _judge_one(q, ans_x, ans_y, model, url, key, sem):
    import httpx

    flip = random.Random(q["id"]).random() < 0.5
    a, b = (ans_y, ans_x) if flip else (ans_x, ans_y)
    body = {
        "model": model,
        "temperature": 0,
        "max_tokens": 16000,  # 判官是推理模型：推理与输出共用上限，6000 时一部分题只出推理不出结论
        "messages": [{"role": "user", "content": PROMPT.replace("{q}", _question_with_prior(q)).replace("{a}", a).replace("{b}", b)}],
    }
    v = None
    for _attempt in range(3):
        async with sem, httpx.AsyncClient(timeout=httpx.Timeout(400, connect=20)) as c:
            r = await c.post(url.rstrip("/") + "/chat/completions", headers={"Authorization": f"Bearer {key}"}, json=body)
            r.raise_for_status()
            txt = r.json()["choices"][0]["message"]["content"] or ""
        s, e = txt.find("{"), txt.rfind("}")
        try:
            v = json.loads(txt[s : e + 1])
            break
        except ValueError:
            continue
    if v is None:
        raise ValueError("judge returned no parsable verdict after 3 tries")
    w = v.get("winner", "tie")
    # 还原到臂：x = 第一个 tag，y = 第二个 tag
    if w == "A":
        w = "y" if flip else "x"
    elif w == "B":
        w = "x" if flip else "y"
    else:
        w = "tie"
    err_x, err_y = (v.get("errors_B", []), v.get("errors_A", [])) if flip else (v.get("errors_A", []), v.get("errors_B", []))
    return {"id": q["id"], "category": q.get("category"), "judge": model, "winner": w, "errors_x": err_x, "errors_y": err_y, "reason": v.get("reason", "")}


async def main(tag_x: str, tag_y: str, model: str = "deepseek-v4-pro") -> None:
    from app.services.chat import _resolve_llm_config

    x, y = _load(tag_x), _load(tag_y)
    # 换判官时结果另存一份（默认判官仍用原文件名，兼容旧结果）：两位判官偏向相反时对照着看
    suffix = "" if model == "deepseek-v4-pro" else f"-{model}"
    out = f"{OUT_DIR}/judge-{tag_x}-vs-{tag_y}{suffix}.jsonl"
    done = set()
    if os.path.exists(out):
        with open(out, encoding="utf-8") as f:
            done = {json.loads(line)["id"] for line in f if line.strip()}
    url, key, _, _, _ = _resolve_llm_config(None)  # 与 model_pair_eval 同一套上游配置，只换模型名
    sem = asyncio.Semaphore(int(os.environ.get("EVAL_CONCURRENCY", "4")))
    ids = [i for i in x if i in y and i not in done and x[i].get("answer") and y[i].get("answer")]

    async def one(i):
        try:
            res = await _judge_one(x[i], x[i]["answer"], y[i]["answer"], model, url, key, sem)
        except Exception as exc:  # 单题失败不拖垮整轮，重跑会补
            print("judge failed", i, exc, file=sys.stderr)
            return
        with open(out, "a", encoding="utf-8") as f:
            f.write(json.dumps(res, ensure_ascii=False) + "\n")

    await asyncio.gather(*(one(i) for i in ids))
    with open(out, encoding="utf-8") as f:
        rows = [json.loads(line) for line in f if line.strip()]
    wx = sum(r["winner"] == "x" for r in rows)
    wy = sum(r["winner"] == "y" for r in rows)
    print(f"{tag_x} 胜 {wx} / {tag_y} 胜 {wy} / 平 {len(rows) - wx - wy}（共 {len(rows)} 题）；"
          f"判官指出硬伤：{tag_x} {sum(bool(r['errors_x']) for r in rows)} 题、{tag_y} {sum(bool(r['errors_y']) for r in rows)} 题")


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:]))
