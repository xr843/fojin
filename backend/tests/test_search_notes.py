"""全文检索也搜夹注：命中夹注的片段加括号接在正文片段后面（阅读页里夹注也是括号小字）。"""

from unittest.mock import AsyncMock

from app.services.search import search_content


async def test_note_fragments_follow_content_fragments_in_brackets():
    hit = {
        "_source": {"text_id": 75, "cbeta_id": "T2128", "title_zh": "一切經音義", "juan_num": 5},
        "_score": 3.0,
        "highlight": {"content": ["<em>骸骨</em>。"], "notes": ["<em>上戶皆反</em>公羊傳云"]},
        "inner_hits": {"matched_juans": {"hits": {"total": {"value": 1}, "hits": [
            {"_source": {"juan_num": 5}, "_score": 3.0, "highlight": {"notes": ["<em>上戶皆反</em>"]}},
        ]}}},
    }  # fmt: skip
    es = AsyncMock()
    es.search.return_value = {"hits": {"hits": [hit]}, "aggregations": {"total_works": {"value": 1}}}
    out = await search_content(es, "上戶皆反")
    r = out["results"][0]
    assert r["highlight"] == ["<em>骸骨</em>。", "（<em>上戶皆反</em>公羊傳云）"]
    assert r["matched_juans"][0]["highlight"] == ["（<em>上戶皆反</em>）"]
    body = es.search.await_args.kwargs["body"]
    assert "notes" in body["highlight"]["fields"]


async def test_preface_fragments_are_labelled_and_never_outrank_the_body():
    hit = {
        "_source": {"text_id": 12547, "cbeta_id": "X0614", "title_zh": "法華經大窾", "juan_num": 1},
        "_score": 0.0,
        "highlight": {"prefaces": ["故以二經大義合解，<em>命名大窾</em>。"]},
        "inner_hits": {"matched_juans": {"hits": {"total": {"value": 1}, "hits": []}}},
    }
    es = AsyncMock()
    es.search.return_value = {"hits": {"hits": [hit]}, "aggregations": {"total_works": {"value": 1}}}
    out = await search_content(es, "命名大窾")
    assert out["results"][0]["highlight"] == ["〔序〕故以二經大義合解，<em>命名大窾</em>。"]
    should = es.search.await_args.kwargs["body"]["query"]["bool"]["should"]
    side = [c["constant_score"] for c in should if "constant_score" in c]
    assert {next(iter(c["filter"]["match_phrase"])) for c in side} == {"notes", "prefaces"}
    assert all(c["boost"] == 0.0 for c in side)


async def test_short_queries_do_not_search_prefaces():
    es = AsyncMock()
    es.search.return_value = {"hits": {"hits": []}, "aggregations": {"total_works": {"value": 0}}}
    await search_content(es, "般若")
    assert "constant_score" not in str(es.search.await_args.kwargs["body"]["query"])


async def test_a_line_found_only_in_a_preface_comes_first():
    """「有窾則不妙」：正文按字词匹配出两千多部，0 分的序会排在百名之外，等于搜不到。"""
    for count, boost in ((0, 1000.0), (7, 0.0)):
        es = AsyncMock()
        es.count.return_value = {"count": count}
        es.search.return_value = {"hits": {"hits": []}, "aggregations": {"total_works": {"value": 0}}}
        await search_content(es, "有窾則不妙")
        should = es.search.await_args.kwargs["body"]["query"]["bool"]["should"]
        assert [c["constant_score"]["boost"] for c in should if "constant_score" in c] == [boost, boost]


async def test_ranking_is_unchanged_when_the_verbatim_check_fails():
    es = AsyncMock()
    es.count.side_effect = RuntimeError("timeout")
    es.search.return_value = {"hits": {"hits": []}, "aggregations": {"total_works": {"value": 0}}}
    await search_content(es, "有窾則不妙")
    should = es.search.await_args.kwargs["body"]["query"]["bool"]["should"]
    assert all(c["constant_score"]["boost"] == 0.0 for c in should if "constant_score" in c)


async def test_the_preface_snippet_leads_when_it_is_the_real_hit():
    hl = {"content": ["卷首<em>大窾</em>"], "prefaces": ["<em>命名大窾</em>。"]}
    hit = {"_source": {"text_id": 1, "juan_num": 1}, "_score": 1000.0, "highlight": hl, "inner_hits": {}}
    for count, first in ((0, "〔序〕<em>命名大窾</em>。"), (3, "卷首<em>大窾</em>")):
        es = AsyncMock()
        es.count.return_value = {"count": count}
        es.search.return_value = {"hits": {"hits": [hit]}, "aggregations": {"total_works": {"value": 1}}}
        assert (await search_content(es, "命名大窾"))["results"][0]["highlight"][0] == first
