"""佛教史长卷人物独立页 /history/people/{id}：可收录、整页渲染、行迹逐站附原文。用真实数据文件渲染。"""

import asyncio
import json
import pathlib
from html import escape
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.api import seo_history_people
from app.api.seo_history_people import render_person_page

PUB = pathlib.Path(__file__).resolve().parents[2] / "frontend" / "public"
PEOPLE = json.loads((PUB / "history-people.json").read_text(encoding="utf-8"))
JOURNEYS = json.loads((PUB / "history-journeys.json").read_text(encoding="utf-8"))
BY_ID = {p["id"]: p for p in PEOPLE["people"]}


def _page(pid: str, lang: str = "zh") -> str:
    return render_person_page(
        BY_ID[pid], JOURNEYS["journeys"].get(pid), JOURNEYS["places"], BY_ID, "https://fojin.app", lang
    )


def test_kumarajiva_page_is_indexable_with_journey_and_sources():
    html = _page("A001583")
    assert "<title>鸠摩罗什（344–413）" in html  # 简体界面转简
    assert '<meta name="robots" content="index, follow" />' in html
    assert '<link rel="canonical" href="https://fojin.app/history/people/A001583" />' in html
    assert 'hreflang="zh-Hant"' in html and 'hreflang="en"' in html
    # 行迹：姑臧这一站与本传原文、阅读页链接
    stop = next(s for s in JOURNEYS["journeys"]["A001583"]["stops"] if s["n"] == "姑臧")
    assert "本传行迹" in html and "姑臧" in html
    assert f'href="https://fojin.app{escape(stop["u"])}"' in html  # & 按 HTML 规范转义成 &amp;
    assert "在佛教史长卷中打开" in html and "/history?p=A001583" in html
    # 到过姑臧的还有：链到他们自己的独立页
    assert "/history/people/A001789" in html  # 昙无谶
    assert '"@type":"Person"' in html
    # 顶部站点导航：回首页与各板块
    assert '<header class="site">' in html and 'href="https://fojin.app/chat"' in html and ">佛学辞典<" in html


def test_traditional_and_english_variants():
    hant = _page("A001583", "zh-Hant")
    assert "鳩摩羅什" in hant and 'lang="zh-Hant"' in hant
    assert 'href="https://fojin.app/history/people/A001583?lang=zh-Hant"' in hant
    en = _page("A001583", "en")
    assert "Journey in the biography" in en


def test_person_without_journey_still_renders():
    pid = next(p for p in BY_ID if p not in JOURNEYS["journeys"])
    html = _page(pid)
    assert "<h1>" in html and "本传行迹" not in html


def test_route_404_for_bad_or_unknown_id():
    async def fake_data(name):
        return PEOPLE if name == "history-people.json" else JOURNEYS

    from fastapi import FastAPI

    app = FastAPI()
    app.include_router(seo_history_people.router)
    client = TestClient(app)
    with patch.object(seo_history_people, "_data", fake_data):
        assert client.get("/history/people/not-an-id").status_code == 404
        assert client.get("/history/people/A999999").status_code == 404
        r = client.get("/history/people/A001583")
        assert r.status_code == 200 and "鸠摩罗什" in r.text


def test_sitemap_lists_every_timeline_person():
    from app.api import sitemap

    async def fake_data(name):
        return PEOPLE

    with patch("app.api.seo_history._data", fake_data):
        resp = asyncio.run(sitemap.sitemap_history_people())
    body = resp.body.decode()
    assert body.count("<loc>https://fojin.app/history/people/A") == len(PEOPLE["people"]) == 372


def test_journey_drops_stops_where_someone_else_moves():
    """「卑摩後入關中」：入关中的是卑摩罗叉，不是罗什——这一站不该算进罗什的行迹；
    「後羅什至姑臧，肇自遠從之」：僧肇跟去了，姑臧要留着。"""
    kmj = JOURNEYS["journeys"]["A001583"]["stops"]
    assert not any("卑摩後入關中" in s["q"] for s in kmj)
    assert any(s["n"] == "姑臧" for s in JOURNEYS["journeys"]["A001598"]["stops"])


def test_xuanzang_journey_is_not_truncated():
    """站数上限曾是 24，把玄奘截在健驮逻国：那烂陀、回长安全丢。全程要在。"""
    stops = JOURNEYS["journeys"]["A000294"]["stops"]
    names = [s["n"] for s in stops]
    assert any("那爛陀" in n for n in names)
    assert len(stops) > 60
    assert not any(n.startswith(("其", "此", "彼")) for n in names)  # 代词式地名不收


def test_xuanzang_journey_ends_with_death_at_yuhua_and_burial():
    """本传最后一段：卒于玉华、改葬樊川——原先止于 663 年蓬莱宫（地名不在当句被规则漏掉；葬地关系点没挂到本人）。"""
    stops = JOURNEYS["journeys"]["A000294"]["stops"]
    assert stops[-1]["n"] == "樊川" and stops[-1].get("burial") == 1 and "葬" in stops[-1]["q"]
    assert stops[-2]["n"] == "玉華"
