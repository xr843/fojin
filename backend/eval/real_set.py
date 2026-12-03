"""真实提问评测集：从生产 chat_messages 抽样，题型比例照真实分布。

为什么：test_set.json 是手工静态集（六类各 15 道百科式问答），而真实读者约两成是贴一段经文
逐段研读、核心用户问的是论典细节（2026-10-13 全量分析）。12-03 与 DILAbot 的对比、详细回答
的实验全在手工题上做，读者真正在用的场景一道没测。

⚠️ 读者的提问与对话只落在生产机 OUT_DIR（默认 /data/eval-real），不进仓库、不出服务器；
本脚本只打印汇总数字。判官也只用问答本来就在用的上游（DeepSeek），不新增接触读者数据的第三方。

抽样规则（先写死）：
- 近 WINDOW_DAYS 天、登录用户（游客不落库）、普通用户（不含管理员账号的自测）；
- 去掉空/过短（<4 字）/过长（>1500 字）/关于助手本身的元问题/完全重复的问题；
- 不含自带 API Key 的读者（他们的提问原本只发给自己选的服务商）；
- 三类：paste=贴了原文（passage_locator 能在藏经里定位到，含 6–11 字的引号短句）、followup=会话里的
  后续提问（带此前最多 20 条历史）、first=会话首问；各类名额按合格池里的真实占比分配；
- 每位用户最多 PER_USER 题（重度用户占比极高，不限就成了为几位用户定制）；
- 另加「难题」：下一句用户在纠错/质疑的提问（关键词粗筛），最多 HARD_MAX 题，同样受每人上限；
- 顺序按 sha256(盐+消息 id)，与时间、id 奇偶无关；换 SAMPLE_SALT 得到一套新的留出集。

看不见什么：chat_messages 不记录提问时的模式——祖师模式、阅读页提问（选中的文本与页面正文不落库）、
带附件、热门卡片模板的提问都会被当成普通问答重放（阅读页的「这段什么意思」脱离选中文本后无解）；
评测链路也不带研读记忆与字数统计。「自带 Key」只能按读者当前是否配了 Key 判断（消息不记录当时用的谁的 Key）。每人上限会让重度用户集中的类别填不满名额，实际占比见汇总行。

用法（一次性容器内）：
    python -u -m eval.real_set sample 120      # → OUT_DIR/cases.jsonl
之后：PAIR_SET=/data/eval-real/cases.jsonl python -m eval.model_pair_eval run <tag> <model>
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import sys
from collections import Counter

OUT_DIR = os.environ.get("REAL_SET_DIR", "/data/eval-real")
SALT = os.environ.get("SAMPLE_SALT", "real-2026-12")
WINDOW_DAYS = int(os.environ.get("WINDOW_DAYS", "90"))
PER_USER = 3
HARD_MAX = 20
HISTORY_MAX = 20  # 同生产 chat_history_max_messages；超预算由 _build_llm_messages 自己裁
POOL_SCAN = 1500  # 定位器要查 ES：只对哈希序靠前的这么多条判型，足够填满名额

CORRECTION_RE = re.compile(
    r"不对|错了|有误|是不是错|搞错|搞混|弄错|不是这样|不是这个|答非所问|"
    r"依据是什么|有.{0,4}依据吗|出处.{0,6}(不对|有误|错)|到底是谁|谁说的|哪里说的|原文没有|没有这句"
)


def _h(*parts) -> str:
    return hashlib.sha256("|".join(str(p) for p in (SALT, *parts)).encode()).hexdigest()


def allocate(shares: dict[str, int], n: int) -> dict[str, int]:
    """各类名额：按合格池占比分配，最大余数法补足到 n。"""
    total = sum(shares.values()) or 1
    raw = {k: v * n / total for k, v in shares.items()}
    out = {k: int(x) for k, x in raw.items()}
    for k in sorted(raw, key=lambda k: raw[k] - out[k], reverse=True)[: n - sum(out.values())]:
        out[k] += 1
    return out


def pick(cands: list[dict], quota: dict[str, int], per_user: int, taken: Counter | None = None) -> list[dict]:
    """cands 已按哈希序；按类名额与每人上限挑题。"""
    taken = taken if taken is not None else Counter()
    left = dict(quota)
    out = []
    for c in cands:
        if left.get(c["category"], 0) <= 0 or taken[c["user_id"]] >= per_user:
            continue
        left[c["category"]] -= 1
        taken[c["user_id"]] += 1
        out.append(c)
    return out


async def sample(n: int) -> None:
    from sqlalchemy import text

    from app.core.elasticsearch import get_es, init_es
    from app.database import async_session
    from app.services.passage_locator import locate_pasted_passage
    from app.services.prompt_builder import _is_meta_question

    out_path = f"{OUT_DIR}/cases.jsonl"
    if os.path.exists(out_path) and os.environ.get("OVERWRITE") != "1":
        # 窗口随日期滑动，重跑得不到同一套题；已有结果是按旧题集跑的，覆盖了就对不上
        sys.exit(f"{out_path} 已存在：换 REAL_SET_DIR / SAMPLE_SALT，或设 OVERWRITE=1")
    await init_es()
    async with async_session() as db:
        rows = (
            await db.execute(
                text(
                    # pos / next_user 在不带时间条件的子查询里算：否则「窗口内第一条」会被当成会话首问
                    # （95 天前开始的会话，80 天前的追问就成了没有上文的 first）。
                    "SELECT * FROM ("
                    "  SELECT m.id, m.session_id, s.user_id, m.content, m.created_at, "
                    "    row_number() OVER (PARTITION BY m.session_id ORDER BY m.created_at, m.id) AS pos, "
                    "    lead(m.content) OVER (PARTITION BY m.session_id ORDER BY m.created_at, m.id) AS next_user "
                    "  FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id "
                    "  JOIN users u ON u.id = s.user_id "
                    # 自带 API Key 的读者：提问原本只发给他自己选的服务商，不能拿来发给平台上游重答
                    "  WHERE m.role = 'user' AND u.role = 'user' AND u.encrypted_api_key IS NULL"
                    ") t WHERE created_at > now() - make_interval(days => :d)"
                ),
                {"d": WINDOW_DAYS},
            )
        ).all()
    # 主查询到此结束会话：判型要几分钟，占着事务不放会被 idle_in_transaction 超时断开
    seen_text: set[str] = set()
    pool = []
    for r in sorted(rows, key=lambda r: _h("msg", r.id)):
        q = (r.content or "").strip()
        key = re.sub(r"\s+", "", q)
        if not (4 <= len(q) <= 1500) or key in seen_text or _is_meta_question(q):
            continue
        seen_text.add(key)
        pool.append(r)
    scan = pool[:POOL_SCAN]
    cands = []
    locate_errors = 0
    for r in scan:
        # 每次定位单开会话（同生产的 _locate_pasted_passage_safe）：共用会话时一次语句超时
        # 会让事务 aborted，之后每次都失败、被吞掉，paste 占比就被悄悄低估
        try:
            async with async_session() as ldb:
                located = await locate_pasted_passage(get_es(), ldb, r.content)
        except Exception as exc:
            located = None
            locate_errors += 1
            if locate_errors > max(5, len(scan) // 50):
                sys.exit(f"定位器出错超过 2%（{locate_errors} 次，最近一次 {type(exc).__name__}）：题型占比不可信，中止")
        cat = "paste" if located is not None else ("first" if r.pos == 1 else "followup")
        cands.append(
            {
                "msg_id": r.id, "session_id": r.session_id, "user_id": r.user_id, "category": cat,
                "question": r.content.strip(),
                "hard": bool(r.next_user and CORRECTION_RE.search(r.next_user[:200])),
            }
        )
    shares = Counter(c["category"] for c in cands)
    quota = allocate(dict(shares), n)
    taken: Counter = Counter()
    chosen = pick(cands, quota, PER_USER, taken)
    chosen_ids = {c["msg_id"] for c in chosen}
    hard_pool = [c for c in cands if c["hard"] and c["msg_id"] not in chosen_ids]
    hard = pick([{**c, "category": "hard"} for c in hard_pool], {"hard": HARD_MAX}, PER_USER, taken)
    by_id = {c["msg_id"]: c for c in hard_pool}
    hard = [by_id[c["msg_id"]] for c in hard]
    for c in hard:
        c["hard_pick"] = True
    cases = []
    for c in chosen + hard:
        hist = []
        if c["category"] != "first":
            async with async_session() as hdb:
                prior = (
                    await hdb.execute(
                        text(
                            "SELECT role, content FROM chat_messages WHERE session_id = :s AND id < :m "
                            "ORDER BY created_at DESC, id DESC LIMIT :k"
                        ),
                        {"s": c["session_id"], "m": c["msg_id"], "k": HISTORY_MAX},
                    )
                ).all()
            hist = [{"role": p.role, "content": p.content} for p in reversed(prior)]
        cases.append(
            {
                "id": "real-" + _h("id", c["msg_id"])[:10],
                "category": c["category"],
                "question": c["question"],
                "history": hist,
                "hard": c["hard"],
                "hard_pick": bool(c.get("hard_pick")),
            }
        )
    os.makedirs(OUT_DIR, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        for c in cases:
            f.write(json.dumps(c, ensure_ascii=False) + "\n")
    users = len({c["user_id"] for c in chosen + hard})
    print(
        f"近 {WINDOW_DAYS} 天用户提问 {len(rows)} 条（不含自带 Key 的读者与管理员），合格 {len(pool)} 条，"
        f"判型 {len(scan)} 条（定位器出错 {locate_errors} 次）：{dict(shares)}\n"
        f"入选 {len(chosen)} 题 {dict(Counter(c['category'] for c in chosen))}，来自 {users} 位用户；"
        f"其中下一句在纠错 {sum(c['hard'] for c in chosen)} 题；另加难题 {len(hard)} 题"
        f"（判型池里共 {sum(c['hard'] for c in cands)} 条带纠错信号）→ {OUT_DIR}/cases.jsonl",
        flush=True,
    )


def load_cases(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "sample":
        sys.path.insert(0, "/app")
        asyncio.run(sample(int(sys.argv[2])))
    else:
        sys.exit(__doc__)
