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
        BY_ID[pid], JOURNEYS["journeys"].get(pid), JOURNEYS["places"], BY_ID, "https://fojin.app", lang,
        JOURNEYS.get("meets", {}).get(pid),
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
    assert body.count("<loc>https://fojin.app/history/people/A") == len(PEOPLE["people"]) == 397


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


def test_kumarajiva_encounters_and_quote_year():
    """相遇：罗什与僧肇在姑臧（「後羅什至姑臧，肇自遠從之」）；引文年号换算：卒于长安 409（弘始十一年）。"""
    html = _page("A001583")
    assert "<h2>相遇</h2>" in html and "/history/people/A001598" in html  # 僧肇
    meets = JOURNEYS["meets"]["A001583"]
    assert any(m["p"] == "A001598" and m["n"] == "姑臧" for m in meets)
    last = JOURNEYS["journeys"]["A001583"]["stops"][-1]
    assert last["n"] == "長安" and last["y"] == 409 and last.get("yq") == 1


def test_meet_rule_cases_from_review():
    """11-29 逐条核对相遇时定下的规则，用当时的真句子钉住。"""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "bhj", pathlib.Path(__file__).resolve().parents[1] / "scripts" / "build_history_journeys.py"
    )
    bhj = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bhj)
    ok = bhj.meet_ok
    assert ok("後羅什至姑臧，肇自遠從之。", "姑臧", {"羅什", "什"}, {"肇", "僧肇"})  # 单字名在句首
    assert ok("時沙門釋道安立寺於太行恒山，弘贊像法，聲甚著聞，遠遂往歸之。", "太行恒山", {"道安"}, {"遠", "慧遠"})
    assert not ok("沼師知是千里之駿，學恐失時，聞長安基師新造疏章，門生填委，聲振天下。", "長安", {"沼", "慧沼"}, {"基師", "窺基"})
    assert not ok("甞典客大陽，與客論趙州宗旨，客曰：法眼禪師昔解后覺銕觜於金陵。", "金陵", {"法眼"}, {"趙州"})
    assert not ok("十八年，於大薦福寺又出《曼殊室利五字心陀羅尼》，沙門智藏譯語，一行筆受。", "大薦福寺", {"一行"}, {"智"})


def test_inner_quotes_become_double_corner_brackets():
    from app.api.seo_history_people import _inner

    assert _inner("謂龜茲王白純曰：「汝國尋衰，吾其去矣。」") == "謂龜茲王白純曰：『汝國尋衰，吾其去矣。』"


def test_pilgrimage_route_renders_before_biography_journey():
    """求法行程（据本人游记）：约年、位置待考、西域記此国条链接；排在本传行迹之前。"""
    import json
    from pathlib import Path

    from app.api.seo_history_people import render_person_page

    pub = Path(__file__).resolve().parents[2] / "frontend" / "public"
    people = json.loads((pub / "history-people.json").read_text(encoding="utf-8"))["people"]
    by_id = {x["id"]: x for x in people}
    jd = json.loads((pub / "history-journeys.json").read_text(encoding="utf-8"))
    own = json.loads((pub / "history-pilgrimages.json").read_text(encoding="utf-8"))["pilgrims"]
    html = render_person_page(
        by_id["A000750"], jd["journeys"]["A000750"], jd["places"], by_id, "https://fojin.app", "zh", None, own["A000750"]
    )
    assert html.index("<h2>求法行程</h2>") < html.index("<h2>本传行迹</h2>")
    assert "耶婆提" in html and "（约 412 年）" in html and "位置待考" in html
    assert "法显生不值佛" in html  # 耆闍崛山那一站的原句（简体界面转简）
    xz = render_person_page(by_id["A000294"], jd["journeys"]["A000294"], jd["places"], by_id, "https://fojin.app", "zh", None, own["A000294"])
    assert "《大唐西域记》此国条" in xz and "（645）" in xz
