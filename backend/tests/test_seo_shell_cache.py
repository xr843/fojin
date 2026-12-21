"""后台给 /history、典籍页套用的前端模板（index.html）：前端更新后要马上换新，取不到时用上一份顶着。"""

import httpx
import pytest

import app.api.seo as seo


class _Frontend:
    """假的前端容器：html 是当前版本的模板；down=True 表示容器正在重建。"""

    def __init__(self):
        self.html, self.down, self.calls = "old", False, 0

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls += 1
        if self.down:
            raise httpx.ConnectError("frontend restarting", request=request)
        return httpx.Response(200, text=self.html)


@pytest.fixture
def frontend(monkeypatch):
    fe = _Frontend()
    real = httpx.AsyncClient
    monkeypatch.setattr(seo.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(fe), **kw))
    monkeypatch.setattr(seo, "_index_html_cache", {})
    fe.now = 1000.0
    monkeypatch.setattr(seo.time, "monotonic", lambda: fe.now)
    return fe


@pytest.mark.anyio
async def test_a_redeployed_frontend_is_picked_up_within_seconds(frontend):
    """旧模板引用的代码块在部署后已不在服务器上：多用一秒，新访客就多看一秒「此页面加载出错」（2026-12-21）。"""
    assert await seo._fetch_index_html() == "old"
    frontend.html = "new"
    frontend.now += 3
    assert await seo._fetch_index_html() == "new"


@pytest.mark.anyio
async def test_a_burst_of_requests_shares_one_fetch(frontend):
    for _ in range(20):
        await seo._fetch_index_html()
    assert frontend.calls == 1


@pytest.mark.anyio
async def test_the_last_shell_is_used_while_the_frontend_is_down(frontend):
    await seo._fetch_index_html()
    frontend.down = True
    frontend.now += 30
    assert await seo._fetch_index_html() == "old"
    frontend.down, frontend.html = False, "new"
    assert await seo._fetch_index_html() == "new"  # 顶着用的那份不续期，前端一回来就换


@pytest.mark.anyio
async def test_without_any_shell_the_error_still_surfaces(frontend):
    frontend.down = True
    with pytest.raises(httpx.HTTPError):
        await seo._fetch_index_html()
