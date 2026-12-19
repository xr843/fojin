"""普通回答：选出的参考段落里没有经、律、论时，另加一段切题的——只加不减，不够切题就不加。"""

import httpx
import pytest

from app.config import settings
from app.services import embedding as emb_mod
from app.services import rag_retrieval as rr


def _r(text_id: int, cbeta: str, score: float, juan: int = 1, **kw) -> dict:
    return {"text_id": text_id, "juan_num": juan, "cbeta_id": cbeta, "score": score, "title_zh": cbeta, "chunk_text": "", **kw}


COMMENTARIES = [_r(1, "X0614", 0.80), _r(2, "T1830", 0.70), _r(3, "X0500", 0.60)]


@pytest.fixture(autouse=True)
def _ratio(monkeypatch):
    monkeypatch.setattr(settings, "root_supplement_ratio", 0.85)


def test_a_relevant_root_passage_is_appended_and_nothing_is_removed():
    root = _r(44, "T1585", 0.55)
    ranked = [*COMMENTARIES, root, _r(45, "T1564", 0.52)]
    assert rr.add_root_passage(COMMENTARIES, ranked) == [*COMMENTARIES, root]


def test_an_off_topic_root_passage_is_not_forced_in():
    assert rr.add_root_passage(COMMENTARIES, [*COMMENTARIES, _r(44, "T1585", 0.40)]) == COMMENTARIES


def test_nothing_happens_when_a_root_text_is_already_there():
    selected = [*COMMENTARIES, _r(40, "T1564", 0.5)]
    assert rr.add_root_passage(selected, [*selected, _r(44, "T1585", 0.9)]) is selected


def test_no_selection_stays_empty():
    assert rr.add_root_passage([], [_r(44, "T1585", 0.9)]) == []


async def _retrieve(monkeypatch, enabled: bool, followups_only: bool = False, **kw):
    calls = []

    async def vsearch(session, emb, limit=5, scope_text_ids=None, lang_list=None):
        return [dict(x) for x in COMMENTARIES] if (lang_list or ["lzh"]) == ["lzh"] else []

    async def roots(emb):
        calls.append(1)
        return [_r(44, "T1585", 0.58, chunk_index=3), _r(1, "X0614", 0.8)]

    async def nothing(*a, **k):
        return []

    async def same(query, results):
        return sorted(results, key=lambda r: -r["score"])

    async def keep(db, q, e, results, *a):
        return results

    class _S:
        async def __aenter__(self):
            return object()

        async def __aexit__(self, *a):
            return False

    async def emb(q):
        return [0.0]

    async def none(*a, **k):
        return None

    for name, fn in {
        "similarity_search": vsearch, "_root_canon_search": roots, "source_similarity_search": nothing, "_rerank": same,
        "_inject_root_sutra_slot": keep, "generate_embedding": emb, "try_precise_text_retrieval": none,
        "_locate_pasted_passage_safe": none, "_attach_parallel_chunks": none, "_attach_mitra_parallels": none,
        "async_session": lambda: _S(),
    }.items():
        monkeypatch.setattr(rr, name, fn)
    monkeypatch.setattr(rr, "_lookup_dictionary_terms", lambda *a: _text(""))
    monkeypatch.setattr(settings, "enable_root_supplement", enabled)
    monkeypatch.setattr(settings, "root_supplement_followups_only", followups_only)
    for c in COMMENTARIES:
        c.setdefault("chunk_index", 0)
    sources, _ = await rr.retrieve_rag_context(None, "唯识三性是什么意思", **kw)
    return [s.text_id for s in sources], len(calls)


async def _text(s):
    return s


async def test_switch_controls_the_extra_search(monkeypatch):
    assert await _retrieve(monkeypatch, False) == ([1, 2, 3], 0)
    assert await _retrieve(monkeypatch, True) == ([1, 2, 3, 44], 1)


async def test_followups_only(monkeypatch):
    """真实提问盲评：追问明显变好，首问没有——先只给追问用。"""
    assert await _retrieve(monkeypatch, True, followups_only=True) == ([1, 2, 3], 0)
    assert await _retrieve(monkeypatch, True, followups_only=True, prev_query="唯识三性") == ([1, 2, 3, 44], 1)


async def test_detailed_answers_are_untouched(monkeypatch):
    assert await _retrieve(monkeypatch, True, prev_query="唯识三性", max_chunks=10) == ([1, 2, 3], 0)


def test_shipped_defaults():
    from app.config import Settings

    f = Settings.model_fields
    assert f["enable_root_supplement"].default is True and f["root_supplement_followups_only"].default is True


async def test_persona_scope_is_never_widened(monkeypatch):
    ids, calls = await _retrieve(monkeypatch, True, scope_text_ids=[1, 2, 3])
    assert 44 not in ids and calls == 0


async def test_embedding_waits_out_a_rate_limit(monkeypatch):
    """上游 429 以前直接让整次检索落空——回答就没有任何参考经文。"""
    replies = [429, 200]
    real = httpx.AsyncClient

    def handler(request):
        return httpx.Response(replies.pop(0), json={"data": [{"index": 0, "embedding": [1.0]}]})

    monkeypatch.setattr(emb_mod.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(emb_mod, "_RATE_LIMIT_DELAYS_S", (0, 0))
    emb_mod._embedding_cache.clear()
    assert await emb_mod.generate_embedding("限流后重试") == [1.0] and replies == []
