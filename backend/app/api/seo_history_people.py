"""佛教史长卷人物的独立页：/history/people/{DILA 编号}（如 /history/people/A001583）。

借鉴「江山时序」的历史专题图志：长卷是交互页，带 ?p= 的链接设了 noindex（同一页面换参数），
于是「鸠摩罗什 生平 行迹」在搜索引擎里找不到佛津。这里给收录的 372 位每人一张可收录的静态页——
服务端整页渲染、不启动 React（与 /persons/{id} 同一做法，爬虫第一次抓就拿到全文）：
小传、生卒朝代、本传原文链接、本传行迹（每站附本传原文一句，链到阅读页那一行）、到过同一地方的人、
师承、藏内著译，以及「在长卷中打开」。

数据都取前端容器里的静态文件（与长卷同源，不另存）：history-people.json、history-journeys.json。
许可：DILA 人名 / 地名规范库与佛教传记文学标注，均 CC BY-SA 3.0，页尾署名。
"""

from __future__ import annotations

import html
import json
import logging
import re

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse

from app.api.seo import public_base_url
from app.api.seo_history import _data, _local, _years
from app.services.seo_lang import SeoLang, hreflang_tags, html_lang, lang_url, og_locale, resolve_lang

logger = logging.getLogger(__name__)
router = APIRouter(tags=["seo"])

_ID = re.compile(r"^A\d{6}$")

_COPY: dict[str, dict] = {
    "zh": {
        "own": "求法行程", "own_note": "据《{b}》逐站整理，每站附原句；「约」字年份按书中夏坐、住留先后推算。", "approx": "约 {y} 年", "gq": "位置待考", "see": "《{b}》此国条",
        "meets": "相遇",
        "burial": "葬",
        "nav": ["佛教史", "AI 问答", "读经", "佛学辞典"],
        "site": "佛津 FoJin",
        "timeline": "中国佛教史长卷",
        "open": "在佛教史长卷中打开",
        "bios": "本传原文",
        "journey": "本传行迹",
        "journey_note": "按《{b}》原文先后排列；年份只标原文记载的。",
        "read": "原文",
        "also": "到过这里的还有",
        "teachers": "师",
        "students": "弟子",
        "works": "藏内著译",
        "works_more": "共 {n} 部，此处列出 {m} 部",
        "desc_tail": "佛津中国佛教史长卷：生平、本传原文与行迹。",
        "attrib": "人物资料：法鼓文理学院 DILA 佛学规范资料库·人名；行迹：DILA 佛教传记文学标注（均 CC BY-SA 3.0）。生卒多有异说，以原典为准。",
        "people": "人物",
    },
    "zh-Hant": {
        "own": "求法行程", "own_note": "據《{b}》逐站整理，每站附原句；「約」字年份按書中夏坐、住留先後推算。", "approx": "約 {y} 年", "gq": "位置待考", "see": "《{b}》此國條",
        "meets": "相遇",
        "burial": "葬",
        "nav": ["佛教史", "AI 問答", "讀經", "佛學辭典"],
        "site": "佛津 FoJin",
        "timeline": "中國佛教史長卷",
        "open": "在佛教史長卷中打開",
        "bios": "本傳原文",
        "journey": "本傳行跡",
        "journey_note": "按《{b}》原文先後排列；年份只標原文記載的。",
        "read": "原文",
        "also": "到過這裡的還有",
        "teachers": "師",
        "students": "弟子",
        "works": "藏內著譯",
        "works_more": "共 {n} 部，此處列出 {m} 部",
        "desc_tail": "佛津中國佛教史長卷：生平、本傳原文與行跡。",
        "attrib": "人物資料：法鼓文理學院 DILA 佛學規範資料庫·人名；行跡：DILA 佛教傳記文學標註（均 CC BY-SA 3.0）。生卒多有異說，以原典為準。",
        "people": "人物",
    },
    "en": {
        "own": "Pilgrimage route", "own_note": "Compiled stop by stop from {b}, each with the original sentence; years marked c. are reckoned from the retreats and stays the book records.", "approx": "c. {y}", "gq": "location uncertain", "see": "{b}: this country",
        "meets": "Encounters",
        "burial": "burial",
        "nav": ["History", "AI Q&A", "Read", "Dictionary"],
        "site": "FoJin",
        "timeline": "Timeline of Chinese Buddhism",
        "open": "Open in the timeline",
        "bios": "Biographies (original text)",
        "journey": "Journey in the biography",
        "journey_note": "In the order of {b}; years only where the text records them.",
        "read": "source",
        "also": "Also here",
        "teachers": "Teachers",
        "students": "Students",
        "works": "Works in the canon",
        "works_more": "{m} of {n} shown",
        "desc_tail": "FoJin Timeline of Chinese Buddhism: life, original biography and journey.",
        "attrib": "Person data: DILA Buddhist Studies Authority Database (persons); journeys: DILA Chinese Buddhist Biographies markup (both CC BY-SA 3.0). Dates are often disputed; the sources prevail.",
        "people": "People",
    },
}

_CSS = (
    "body{font-family:-apple-system,Segoe UI,PingFang SC,'Noto Serif SC',serif;max-width:760px;margin:24px auto;"
    "padding:0 16px;line-height:1.75;color:#2b2318;background:#f8f5ef}"
    "a{color:#8b2500}h1{font-size:1.8rem;margin:0 0 4px}"
    "h2{font-size:1.1rem;margin:28px 0 8px;border-bottom:1px solid #d9d0c1;padding-bottom:4px}"
    ".meta{color:#5c4f3d;margin:0 0 6px}.alt{color:#746958;font-size:.9rem}.note{color:#746958;font-size:.85rem}"
    ".open{display:inline-block;margin:10px 0;padding:6px 14px;border:1px solid #8b2500;border-radius:6px;"
    "text-decoration:none}ol.j{padding-left:1.6em}ol.j li{margin:8px 0}.q{color:#5c4f3d;font-size:.95rem}"
    ".chips a{margin-right:8px}footer{margin-top:36px;color:#746958;font-size:.8rem}"
    # 站点导航：从搜索引擎或长卷进来的读者要能回到别的板块（11-29 用户核查时提出）
    ".site{display:flex;align-items:baseline;gap:18px;flex-wrap:wrap;margin:-8px 0 22px;padding-bottom:10px;"
    "border-bottom:1px solid #d9d0c1}.site .logo{font-size:1.25rem;font-weight:700;letter-spacing:.2em;"
    "color:#2b2318;text-decoration:none}.site nav a{margin-right:14px;color:#5c4f3d;text-decoration:none}"
    ".site nav a:hover{color:#8b2500}"
)


def _inner(s: str) -> str:
    """引文外面再套「」显示：原文里的「」改成『』（中文排版内层用『』）。"""
    return s.replace("「", "『").replace("」", "』")


def _e(s: str) -> str:
    return html.escape(s or "", quote=True)


def _person_url(base: str, pid: str, lang: SeoLang) -> str:
    return lang_url(base, f"/history/people/{pid}", lang)


def render_person_page(
    p: dict, journey: dict | None, places: dict, by_id: dict[str, dict], base: str, lang: SeoLang,
    meets: list[dict] | None = None,
    own: dict | None = None,
) -> str:
    c = _COPY[lang]
    L = (lambda s: _local(s, lang))  # noqa: E731 — 数据是繁体，简体界面转简
    name = L(p["n"])
    yrs = _years(p)
    path = f"/history/people/{p['id']}"
    canonical = lang_url(base, path, lang)
    dy = L(p.get("dy", ""))

    title = f"{name}{f'（{yrs}）' if yrs else ''} · {c['timeline']} — {c['site']}"
    lead = L(p.get("bio", "")) or name
    stops = (journey or {}).get("stops", [])
    route = "→".join(L(s["n"]) for s in stops[:8])
    desc = "，".join(x for x in (f"{name}（{dy}{' ' + yrs if yrs else ''}）", lead[:90], route and f"{c['journey']}：{route}") if x)
    desc = (desc + "。" + c["desc_tail"])[:300]

    def plink(pid: str) -> str:
        q = by_id.get(pid)
        return f'<a href="{_e(_person_url(base, pid, lang))}">{_e(L(q["n"]))}</a>' if q else ""

    parts = [
        f'<!doctype html><html lang="{html_lang(lang)}"><head><meta charset="utf-8" />',
        '<meta name="viewport" content="width=device-width, initial-scale=1" />',
        f"<title>{_e(title)}</title>",
        f'<meta name="description" content="{_e(desc)}" />',
        f'<link rel="canonical" href="{_e(canonical)}" />',
        hreflang_tags(base, path),
        '<meta name="robots" content="index, follow" />',
        f'<meta property="og:type" content="profile" /><meta property="og:title" content="{_e(title)}" />',
        f'<meta property="og:description" content="{_e(desc)}" /><meta property="og:url" content="{_e(canonical)}" />',
        f'<meta property="og:locale" content="{og_locale(lang)}" />',
    ]
    jsonld = {
        "@context": "https://schema.org",
        "@type": "Person",
        "name": name,
        "alternateName": [L(x) for x in p.get("alt", [])[:8]],
        "description": lead[:300],
        "url": canonical,
        "sameAs": [f"https://authority.dila.edu.tw/person/search.php?aid={p['id']}"],
    }
    if p.get("b") and p["b"][0] == p["b"][1]:
        jsonld["birthDate"] = str(p["b"][0])
    if p.get("d") and p["d"][0] == p["d"][1]:
        jsonld["deathDate"] = str(p["d"][0])
    crumbs = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": c["site"], "item": lang_url(base, "/", lang)},
            {"@type": "ListItem", "position": 2, "name": c["timeline"], "item": lang_url(base, "/history", lang)},
            {"@type": "ListItem", "position": 3, "name": name, "item": canonical},
        ],
    }
    for obj in (jsonld, crumbs):
        parts.append(
            '<script type="application/ld+json">'
            + json.dumps(obj, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
            + "</script>"
        )
    parts.append(f"<style>{_CSS}</style></head><body>")
    q = "" if lang == "zh" else f"?lang={lang}"
    nav_paths = ("/history", "/chat", "/read", "/dictionary")
    parts.append(
        f'<header class="site"><a class="logo" href="{_e(base + "/" + q)}">佛津</a><nav>'
        + "".join(f'<a href="{_e(base + path + q)}">{_e(label)}</a>' for path, label in zip(nav_paths, c["nav"], strict=True))
        + "</nav></header>"
    )
    parts.append(f'<p class="note"><a href="{_e(lang_url(base, "/history", lang))}">{_e(c["timeline"])}</a> · {_e(c["people"])}</p>')
    parts.append(f"<h1>{_e(name)}</h1>")
    parts.append(f'<p class="meta">{_e(" · ".join(x for x in (dy, yrs) if x))}</p>')
    alts = [L(x) for x in ([p["dn"]] if p.get("dn") and p["dn"] != p["n"] else []) + p.get("alt", [])][:8]
    if alts:
        parts.append(f'<p class="alt">{_e("、".join(alts))}</p>')
    if p.get("bio"):
        parts.append(f"<p>{_e(L(p['bio']))}</p>")
    open_url = f"{base}/history?p={p['id']}" + ("" if lang == "zh" else f"&lang={lang}")
    parts.append(f'<a class="open" href="{_e(open_url)}">{_e(c["open"])}</a>')

    if p.get("bios"):
        parts.append(f"<h2>{_e(c['bios'])}</h2><ul>")
        for b in p["bios"]:
            parts.append(f'<li><a href="{_e(base + b["u"])}">{_e(L(b["t"]))}</a></li>')
        parts.append("</ul>")

    if own and own.get("stops"):
        # 求法僧「据本人游记」的完整行程（法显、义净、玄奘），放在本传行迹之前
        parts.append(f"<h2>{_e(c['own'])}</h2>")
        parts.append(f'<p class="note">{_e(c["own_note"].format(b=L(own["b"])))}</p><ol class="j">')
        see = own.get("see")
        for s in own["stops"]:
            year = ""
            if "y" in s:
                year = "（" + (c["approx"].format(y=s["y"]) if s.get("ya") else str(s["y"])) + "）"
            gq = f'<span class="note">（{_e(c["gq"])}）</span>' if s.get("gq") else ""
            xlink = (
                f' <a href="{_e(base + s["x"])}">{_e(c["see"].format(b=L(see)))}</a>' if s.get("x") and see else ""
            )
            parts.append(
                f"<li><strong>{_e(L(s['n']))}</strong>{_e(year)}{gq}"
                f'<div class="q">「{_e(_inner(L(s["q"])))}」<a href="{_e(base + s["u"])}">{_e(c["read"])}</a>{xlink}</div></li>'
            )
        parts.append("</ol>")

    if stops:
        parts.append(f"<h2>{_e(c['journey'])}</h2>")
        parts.append(f'<p class="note">{_e(c["journey_note"].format(b=L(journey["b"])))}</p><ol class="j">')
        for s in stops:
            year = (f"（{s['y']}）" if "y" in s else "") + (f"（{c['burial']}）" if s.get("burial") else "")
            others = [v["p"] for v in places.get(s.get("pl", ""), {}).get("v", []) if v["p"] != p["id"] and v["p"] in by_id][:6]
            also = (
                f'<div class="note chips">{_e(c["also"])}：{"".join(plink(o) for o in others)}</div>' if others else ""
            )
            parts.append(
                f"<li><strong>{_e(L(s['n']))}</strong>{_e(year)}"
                f'<div class="q">「{_e(_inner(L(s["q"])))}」<a href="{_e(base + s["u"])}">{_e(c["read"])}</a></div>{also}</li>'
            )
        parts.append("</ol>")

    meets = [m for m in (meets or []) if m["p"] in by_id]
    if meets:
        parts.append(f"<h2>{_e(c['meets'])}</h2><ul>")
        for m in meets:
            year = f"（{m['y']}）" if "y" in m else ""
            parts.append(
                f"<li>{plink(m['p'])} · {_e(L(m['n']))}{_e(year)}"
                f'<div class="q">「{_e(_inner(L(m["q"])))}」<a href="{_e(base + m["u"])}">{_e(c["read"])}</a></div></li>'
            )
        parts.append("</ul>")

    for key, ids in (("teachers", p.get("te", [])), ("students", p.get("st", []))):
        links = [plink(i) for i in ids if i in by_id]
        if links:
            parts.append(f'<h2>{_e(c[key])}</h2><p class="chips">{"".join(links)}</p>')

    if p.get("works"):
        parts.append(f"<h2>{_e(c['works'])}</h2><ul>")
        for w in p["works"]:
            parts.append(f'<li><a href="{_e(base + w["u"])}">{_e(L(w["t"]))}</a> <span class="note">{_e(w["c"])}</span></li>')
        parts.append("</ul>")
        if p.get("wn", 0) > len(p["works"]):
            parts.append(f'<p class="note">{_e(c["works_more"].format(n=p["wn"], m=len(p["works"])))}</p>')

    parts.append(f"<footer>{_e(c['attrib'])}</footer></body></html>")
    return "".join(parts)


@router.api_route("/history/people/{pid}", methods=["GET", "HEAD"], response_class=HTMLResponse, include_in_schema=False)
async def history_person_page(pid: str, request: Request):
    if not _ID.match(pid):
        raise HTTPException(status_code=404, detail="person not found")
    lang = resolve_lang(request)
    try:
        people = (await _data("history-people.json")).get("people", [])
        jdata = await _data("history-journeys.json")
    except (httpx.HTTPError, ValueError) as e:
        logger.warning("history person page data unavailable: %s", e)
        raise HTTPException(status_code=503, detail="data unavailable") from None
    by_id = {x["id"]: x for x in people}
    p = by_id.get(pid)
    if p is None:
        raise HTTPException(status_code=404, detail="person not found")
    try:  # 求法行程另存一份，取不到不影响整页
        own = (await _data("history-pilgrimages.json")).get("pilgrims", {}).get(pid)
    except (httpx.HTTPError, ValueError) as e:
        logger.warning("history pilgrimages unavailable: %s", e)
        own = None
    page = render_person_page(
        p, jdata.get("journeys", {}).get(pid), jdata.get("places", {}), by_id, public_base_url(request), lang,
        jdata.get("meets", {}).get(pid), own,
    )
    return HTMLResponse(page, headers={"Cache-Control": "public, max-age=3600"})
