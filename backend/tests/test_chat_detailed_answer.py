"""「详细回答」（12-03）：读者点了才走的深答——作答要求、答案上限、补读原文只进模型上下文。"""

from app.schemas.chat import ChatRequest
from app.services.chat import _answer_token_cap
from app.services.prompt_builder import DETAIL_ANSWER_SUFFIX, _build_llm_messages
from app.services.rag_retrieval import _format_context_block


def test_request_defaults_to_concise():
    assert ChatRequest(message="五蕴是什么").detail is False
    assert ChatRequest(message="五蕴是什么", detail=True).detail is True


def test_detail_suffix_goes_last_in_system_prompt_only_when_asked():
    plain = _build_llm_messages([], "[出处: 某经]\n经文", "五蕴是什么")
    deep = _build_llm_messages([], "[出处: 某经]\n经文", "五蕴是什么", detail=True)
    assert DETAIL_ANSWER_SUFFIX not in plain[0]["content"]
    assert deep[0]["content"].endswith(DETAIL_ANSWER_SUFFIX)
    assert deep[0]["content"].startswith(plain[0]["content"])
    assert "依据与限制" in DETAIL_ANSWER_SUFFIX


def test_answer_token_cap():
    assert _answer_token_cap(None, False) == 2000
    assert _answer_token_cap(None, True) == 4000
    assert _answer_token_cap("整页正文", True) == 8000


def test_expanded_text_feeds_the_model_but_not_the_chunk():
    r = {"chunk_text": "色不異空", "context_text": "舍利子色不異空空不異色", "title_zh": "心經", "juan_num": 1}
    block = _format_context_block(r)
    assert "舍利子色不異空空不異色" in block
    assert r["chunk_text"] == "色不異空"


def test_detail_multistep_retrieval_is_full_canon_only():
    from app.services.chat import _uses_detail_retrieval

    assert _uses_detail_retrieval(True, None, None) is True
    assert _uses_detail_retrieval(False, None, None) is False
    # 资料库为空的祖师：scope=[] 表示「一部经都不许」，不能当成没限定走全库
    assert _uses_detail_retrieval(True, object(), []) is False
    assert _uses_detail_retrieval(True, object(), [1, 2]) is False
