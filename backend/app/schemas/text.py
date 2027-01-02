from datetime import datetime

from pydantic import BaseModel


class TextBase(BaseModel):
    taisho_id: str | None = None
    cbeta_id: str
    title_zh: str
    title_sa: str | None = None
    title_bo: str | None = None
    title_pi: str | None = None
    translator: str | None = None
    dynasty: str | None = None
    fascicle_count: int | None = None
    category: str | None = None
    subcategory: str | None = None
    cbeta_url: str | None = None


class TextIdentifierBrief(BaseModel):
    source_code: str
    source_name: str
    source_uid: str
    source_url: str | None = None


class TextResponseBase(TextBase):
    """Base response without lazy-loaded fields (safe for from_attributes)."""
    id: int
    has_content: bool = False
    content_char_count: int = 0
    lang: str = "lzh"
    created_at: datetime
    # Canon (底本) derived from cbeta_id prefix at serialization time.
    # canon is the machine code (taisho/xuzang/pali/kangyur/gretil);
    # canon_label is the Chinese display string (大正藏 / 卍续藏 / …).
    # Both NULL when the cbeta_id prefix is unrecognized.
    canon: str | None = None
    canon_label: str | None = None
    # Goryeo (Tripitaka Koreana) cross-reference: K-number + KABC reader URL,
    # NULL when the text has no Goryeo parallel.
    goryeo_k: str | None = None
    kabc_url: str | None = None

    model_config = {"from_attributes": True}


class TextResponse(TextResponseBase):
    """Extended response; source_name and identifiers are set manually when needed."""
    source_name: str | None = None
    identifiers: list[TextIdentifierBrief] = []


class JuanInfo(BaseModel):
    juan_num: int
    char_count: int


class JuanListResponse(BaseModel):
    text_id: int
    title_zh: str
    total_juans: int
    juans: list[JuanInfo]


class JuanLanguagesResponse(BaseModel):
    text_id: int
    juan_num: int
    languages: list[str]
    default_lang: str


class JuanContentResponse(BaseModel):
    text_id: int
    cbeta_id: str
    title_zh: str
    juan_num: int
    total_juans: int
    content: str
    char_count: int
    lang: str = "lzh"
    prev_juan: int | None = None
    next_juan: int | None = None
    # 本卷是否有读诵音频。前端据此决定要不要请求 /audio —— 没有就不问，省一个 404。
    has_audio: bool = False
    # Reader-side base-edition (底本) declaration. Same provenance as
    # TextResponseBase.canon — derived from cbeta_id prefix.
    canon: str | None = None
    canon_label: str | None = None
    # 正文取自 CBETA 哪一版（"2025.R3"）；非 CBETA 来源为 null。
    cbeta_release: str | None = None
    # 标点是谁加的：new / original / basic / ai；不明为 null。
    cbeta_punctuation: str | None = None


class RelatedTranslation(BaseModel):
    id: int
    title: str
    lang: str
    relation_type: str


class SearchHit(BaseModel):
    id: int
    taisho_id: str | None = None
    cbeta_id: str
    title_zh: str
    translator: str | None = None
    dynasty: str | None = None
    category: str | None = None
    cbeta_url: str | None = None
    has_content: bool = False
    source_code: str | None = None
    score: float | None = None
    highlight: dict[str, list[str]] | None = None
    related_translations: list[RelatedTranslation] = []


class FacetBucket(BaseModel):
    key: str
    count: int


class SearchResponse(BaseModel):
    total: int
    page: int
    size: int
    results: list[SearchHit]
    suggestion: str | None = None
    # Only with ?facets=true: {"canon"|"lang"|"dynasty"|"section": [{key, count}]}
    # — see services/search_facets.py. Absent (null) otherwise.
    facets: dict[str, list[FacetBucket]] | None = None


class CrossLanguageSearchHit(BaseModel):
    id: int
    taisho_id: str | None = None
    cbeta_id: str
    title_zh: str
    title_en: str | None = None
    title_sa: str | None = None
    title_pi: str | None = None
    title_bo: str | None = None
    translator: str | None = None
    dynasty: str | None = None
    category: str | None = None
    cbeta_url: str | None = None
    has_content: bool = False
    source_code: str | None = None
    lang: str = "lzh"
    score: float | None = None
    highlight: dict[str, list[str]] | None = None
    related_translations: list[RelatedTranslation] = []


class CrossLanguageSearchResponse(BaseModel):
    total: int
    page: int
    size: int
    results: list[CrossLanguageSearchHit]
    suggestion: str | None = None


class SemanticSearchHit(BaseModel):
    """语义搜索结果项"""
    text_id: int
    juan_num: int
    title_zh: str
    translator: str | None = None
    dynasty: str | None = None
    category: str | None = None
    source_code: str | None = None
    cbeta_id: str | None = None
    cbeta_url: str | None = None
    has_content: bool = False
    snippet: str  # 匹配的文本片段
    similarity_score: float  # 余弦相似度分数
    # 2026-11-25：llms.txt 写明「每条结果都带 URN」，此前只有 MCP 层补了、HTTP 接口没有
    urn: str | None = None
    license: str | None = None  # 这段文字的许可，如 CC BY-NC-SA 3.0 TW（CBETA）


class SemanticSearchResponse(BaseModel):
    """语义搜索响应"""
    total: int
    results: list[SemanticSearchHit]
    error: str | None = None  # 服务异常时返回错误提示信息
