"""分卷阅读页 /texts/{id}/read?juan=N：初始 HTML 里要有这一卷的正文，而且允许收录。

2026-12-19：在 ChatGPT 里问《法華經大窾》，它引的是 Deer Park。佛津有这部书，但分卷页给搜索工具的
只有网站通用介绍，并标了 noindex。外壳用真实的 frontend/index.html，不手写——手写的外壳曾漏掉 og 标签。
"""

import re
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

import app.api.seo as seo
import app.api.sitemap as sitemap
from app.database import get_db
from app.main import app

SHELL = (Path(__file__).parents[2] / "frontend" / "index.html").read_text(encoding="utf-8")
J1 = (
    "法華大窾自敘\n予初習法華時，即知此經是如來自陳出世本懷，然\n不知妙法蓮華命題之意。每於禪誦之暇，拈此四字，\n"
    "沉思，胸中著一疑團也。涵泳日久，而後灼見二經一\n貫之旨。故以二經大義合解，命名大窾。庶讀法華者，\n"
)


def _text(**kw):
    base = dict(
        id=12547, title_zh="法華經大窾", translator="通潤箋", dynasty="明", cbeta_id="X0614", lang="lzh",
        title_en=None, title_sa=None, title_pi=None, title_bo=None,
    )
    return SimpleNamespace(**{**base, **kw})


async def no_prefaces(db, text_id, juan):
    return []


@pytest.fixture
def page(monkeypatch):
    async def shell(suffix=""):
        return SHELL

    monkeypatch.setattr(seo, "_fetch_index_html", shell)
    app.dependency_overrides[get_db] = lambda: None

    async def get(path: str, text=None, juans=None):
        text = text or _text()
        juans = {1: J1, 2: "譬喻品第三\n朽宅已堪畏，況多諸苦叢。\n"} if juans is None else juans

        async def by_id(db, tid):
            return text

        async def juan_of(db, tid, n):
            nums = sorted(juans)
            if not nums or (n is not None and n not in nums):
                return None
            k = nums[0] if n is None else n
            return k, juans[k], nums

        monkeypatch.setattr(seo, "get_text_by_id", by_id)
        monkeypatch.setattr(seo, "_fetch_juan", juan_of)
        monkeypatch.setattr(seo, "get_juan_prefaces", no_prefaces)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://fojin.app") as c:
            return (await c.get(path)).text

    yield get
    app.dependency_overrides.pop(get_db, None)


def _one(html: str, pattern: str) -> str:
    found = re.findall(pattern, html)
    assert len(found) == 1, found
    return found[0]


@pytest.mark.anyio
async def test_fascicle_text_is_in_the_initial_html_and_indexable(page):
    html = await page("/texts/12547/read?juan=1")
    body = html.split('<main id="seo-content">')[1].split("</main>")[0]
    # CBETA 的硬换行接起来了，整句搜得到
    assert "而後灼見二經一貫之旨。故以二經大義合解，命名大窾。" in body
    assert _one(html, r'<meta name="robots" content="([^"]+)"') == "index, follow"
    assert _one(html, r'<link rel="canonical" href="([^"]+)"') == "https://fojin.app/texts/12547/read?juan=1"
    title = _one(html, r"<title>([^<]+)</title>")
    assert "法華經大窾" in title and "法华经大窾" in title and "卷1" in title
    # 正文不能只放在 <noscript> 里：不少抓取器会整块丢掉
    assert "命名大窾" in re.sub(r"<noscript>.*?</noscript>", "", html, flags=re.S)
    assert "CBETA" in body and "CC BY-NC-SA" in body
    assert 'href="https://fojin.app/texts/12547/read?juan=2"' in body


@pytest.mark.anyio
async def test_read_without_juan_canonicalises_to_the_first_fascicle(page):
    html = await page("/texts/12547/read")
    assert _one(html, r'<link rel="canonical" href="([^"]+)"') == "https://fojin.app/texts/12547/read?juan=1"


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("path", "kw", "juans"),
    [
        ("/texts/12547/read?juan=99", {}, None),  # 没有这一卷
        ("/texts/12547/read", {}, {}),  # 没有汉文正文（巴利、藏文、只有目录）
        ("/texts/12547/read?juan=1", {"cbeta_id": "Xa001"}, None),  # CBETA 的现代附文
    ],
)
async def test_pages_without_text_stay_noindex(page, path, kw, juans):
    html = await page(path, _text(**kw), juans)
    assert _one(html, r'<meta name="robots" content="([^"]+)"') == "noindex, follow"
    assert "命名大窾" not in html


@pytest.mark.anyio
@pytest.mark.parametrize("juan", ["abc", "-1", "1;drop", "99999", "١"])
async def test_bad_juan_parameter_is_not_an_error(page, juan):
    assert 'id="root"' in await page(f"/texts/12547/read?juan={juan}")


@pytest.mark.parametrize(
    ("translator", "zh", "hant"),
    [
        ("鳩摩羅什", "鳩摩羅什译", "鳩摩羅什譯"),
        ("施護等", "施護等译", "施護等譯"),
        ("天親菩薩造  後秦 鳩摩羅什", "天親菩薩造  後秦 鳩摩羅什译", "天親菩薩造  後秦 鳩摩羅什譯"),
        ("通潤箋", "通潤箋", "通潤箋"),
        ("智旭述", "智旭述", "智旭述"),
        ("鳩摩羅什譯", "鳩摩羅什譯", "鳩摩羅什譯"),
    ],
)
def test_byline_does_not_call_a_commentator_a_translator(translator, zh, hant):
    assert seo._byline(translator, "zh") == zh
    assert seo._byline(translator, "zh-Hant") == hant


def test_jsonld_names_a_commentator_as_author():
    url = "https://fojin.app/texts/1"
    assert seo._build_text_jsonld(_text(), canonical_url=url)["author"]["name"] == "通潤箋"
    ld = seo._build_text_jsonld(_text(translator="鳩摩羅什"), canonical_url=url)
    assert ld["translator"]["name"] == "鳩摩羅什" and "author" not in ld


@pytest.mark.anyio
async def test_sitemap_lists_every_fascicle(monkeypatch):
    async def pages(session):
        return [(7, 1, "2026-01-01"), (12547, 2, datetime(2026, 1, 2).strftime("%Y-%m-%d"))]

    monkeypatch.setattr(sitemap, "get_all_juan_pages", pages)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://fojin.app") as c:
        xml = (await c.get("/sitemap-juans.xml")).text
    assert "<loc>https://fojin.app/texts/12547/read?juan=2</loc>" in xml and xml.count("<url>") == 2
