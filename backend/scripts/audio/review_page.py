"""给法师听审用的本地网页：完整音频 + 重点句清单，点哪句跳到哪句。

重点句三级：
  ★咒语   —— 课诵本补段（recite.append），或含词典里标「⚠️待審」的咒语条目
  待审词条 —— 含词典里 status=seed（尚未经法师确认）的条目，并注出所填读音
  多音字   —— 含易错多音字

已确认（confirmed）的条目不再列出，听审一轮比一轮短。

用法::

    cd backend
    python -m scripts.audio.review_page --text-id 20 --cues out/audio/20/1-aafbc221.cues.json \\
        --audio-name 阿弥陀经.mp3 --title "佛说阿弥陀经（鸠摩罗什译）" --out-dir "/mnt/c/.../4-阿弥陀经听审"
"""

from __future__ import annotations

import argparse
import html
import json
import shutil
import urllib.request
from pathlib import Path

POLY = "為應著行數降樂解長重那"
LEXICON = Path(__file__).with_name("lexicon.tsv")


def load_seed_terms() -> tuple[dict[str, str], set[str]]:
    """返回 (待审条目 → 读音, 其中的咒语条目)。"""
    seed: dict[str, str] = {}
    mantra: set[str] = set()
    for line in LEXICON.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        cols = line.split("\t")
        if len(cols) >= 3 and cols[2] == "seed" and len(cols[0]) >= 2:
            seed[cols[0]] = cols[1]
            if len(cols) >= 4 and "⚠️待審" in cols[3]:
                mantra.add(cols[0])
    return seed, mantra


def ts(ms: int) -> str:
    s = ms // 1000
    return f"{s // 60:02d}:{s % 60:02d}"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="生成听审网页")
    ap.add_argument("--text-id", type=int, required=True)
    ap.add_argument("--juan", type=int, default=1)
    ap.add_argument("--cues", required=True)
    ap.add_argument("--audio-name", required=True)
    ap.add_argument("--title", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--recite-append", nargs="*", default=[], help="课诵本补段原文（这些段一律列为★咒语）")
    args = ap.parse_args(argv)

    meta = json.loads(Path(args.cues).read_text(encoding="utf-8"))
    req = urllib.request.Request(
        f"https://fojin.app/api/texts/{args.text_id}/juans/{args.juan}", headers={"User-Agent": "curl/8.5.0"}
    )
    raw = json.load(urllib.request.urlopen(req, timeout=30))["content"]
    seed, mantra = load_seed_terms()

    rows = []
    n = len(meta["cues"])
    for i, c in enumerate(meta["cues"]):
        shown = raw[c["char_start"]:c["char_end"]].replace("\n", "")
        # 课诵本补段：念的是补段原文，屏幕上高亮的是 CBETA 那一段
        appended = i >= n - len(args.recite_append)
        spoken = args.recite_append[i - (n - len(args.recite_append))] if appended else shown
        hits = [k for k in seed if k in spoken]
        pchars = sorted({ch for ch in spoken if ch in POLY})
        level = 3 if appended or any(k in mantra for k in hits) else 2 if hits else 1 if pchars else 0
        rows.append((c["time_ms"], spoken, hits, pchars, level, appended))

    def item(r: tuple) -> str:
        ms, t, hits, pchars, level, appended = r
        tag = {3: "★咒语", 2: "待审词条", 1: "多音字", 0: ""}[level]
        note = "；".join(f"{k}={seed[k]}" for k in hits) or ("多音字：" + "、".join(pchars) if pchars else "")
        if appended:
            note = "课诵本补段（屏幕上高亮的是 CBETA 原文的咒）" + ("；" + note if note else "")
        return (f'<li class="l{level}" onclick="go({ms})"><b>{ts(ms)}</b> <span class="tag">{tag}</span> '
                f'{html.escape(t)}<div class="note">{html.escape(note)}</div></li>')

    focus = sorted([r for r in rows if r[4] >= 1], key=lambda r: (-r[4], r[0]))
    cnt = {lv: sum(r[4] == lv for r in rows) for lv in (3, 2, 1)}
    page = f"""<!doctype html><meta charset="utf-8"><title>{html.escape(args.title)}听审</title>
<style>body{{font-family:"Noto Serif SC","Microsoft YaHei",serif;max-width:900px;margin:20px auto;padding:0 12px;line-height:1.7}}
audio{{width:100%;position:sticky;top:0;background:#fff;z-index:2}} li{{cursor:pointer;margin:6px 0;list-style:none;padding:4px 8px;border-radius:4px}}
li:hover{{background:#f5efe3}} .tag{{font-size:12px;padding:0 6px;border-radius:3px;background:#eee}}
.l3 .tag{{background:#c0392b;color:#fff}} .l2 .tag{{background:#d4a017;color:#fff}} .note{{font-size:13px;color:#8a6d3b}} h2{{margin-top:28px}}</style>
<h1>{html.escape(args.title)} 听审 · {meta['duration_ms'] / 60000:.1f} 分钟 · {n} 句</h1>
<audio id="a" controls src="{html.escape(args.audio_name)}"></audio>
<p>点任一句跳到该处播放。请先听「★咒语」与「待审词条」（读音是我按常见读法填的，最需要您定），再按需从头通听。
发现读错：记下时间、字与正确读法（例：「03:12 拘絺羅 应读 jū chī luó」）发给我即可。</p>
<h2>重点听（★咒语 {cnt[3]} · 待审词条 {cnt[2]} · 多音字 {cnt[1]}）</h2><ul>{"".join(item(r) for r in focus)}</ul>
<h2>全部 {n} 句（通听对照）</h2><ul>{"".join(item(r) for r in rows)}</ul>
<script>const a=document.getElementById('a');function go(ms){{a.currentTime=ms/1000;a.play()}}</script>"""
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{args.title}听审.html").write_text(page, encoding="utf-8")
    shutil.copyfile(Path(args.cues).with_suffix("").with_suffix(".mp3"), out / args.audio_name)
    print(f"重点 ★咒语 {cnt[3]} · 待审词条 {cnt[2]} · 多音字 {cnt[1]} → {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
