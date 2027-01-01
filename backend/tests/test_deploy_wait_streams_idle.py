"""部署重启后端前，先等该副本手上的回答写完（2027-01-01）。

起因：一次部署的滚动重启正好落在一条回答生成到一半的时候。容器停止只给 10 秒收尾，生成任务被杀，
回答没有写完也没有落库；读者页面连着两次去续传、各空等 60 秒，看上去就是「卡住了」
（Redis 里那次提问的暂存帧停在思考中途、没有结束标记，最后一句与读者截图的最后一句相同）。

两部分：
- 后端 ``GET /api/chat/stream/active``：本进程还在生成几条回答，只有容器内（回环地址）查得到；
- ``deploy/wait-streams-idle.sh``：deploy.sh 重启每个副本前调用，等这个数归零（有上限，永远以 0 退出）。
"""

import asyncio
import os
import re
import stat
import subprocess
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

from app.api import chat as chat_api
from app.api.chat import _survive_disconnect, active_stream_count

ROOT = Path(__file__).resolve().parents[2]
WAIT_SH = ROOT / "deploy" / "wait-streams-idle.sh"
DEPLOY_SH = ROOT / "deploy.sh"


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(chat_api.router, prefix="/api")
    return app


def _client(app: FastAPI, peer: str) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=(peer, 40000)), base_url="http://t")


@pytest.mark.asyncio
async def test_active_count_follows_generation_not_the_browser_connection():
    """浏览器断开后回答仍在服务器上生成（_survive_disconnect）——这段时间也必须算「正在生成」。"""
    release = asyncio.Event()

    async def fake_stream():
        yield "data: 1\n\n"
        await release.wait()
        yield "data: done\n\n"

    assert active_stream_count() == 0
    got = []

    async def consume():
        async for chunk in _survive_disconnect(fake_stream()):
            got.append(chunk)

    consumer = asyncio.create_task(consume())
    await asyncio.sleep(0.02)
    assert active_stream_count() == 1

    consumer.cancel()  # 浏览器断开
    with pytest.raises(asyncio.CancelledError):
        await consumer
    assert active_stream_count() == 1  # 生成还没完

    release.set()
    for _ in range(50):
        if active_stream_count() == 0:
            break
        await asyncio.sleep(0.02)
    assert active_stream_count() == 0


@pytest.mark.asyncio
async def test_endpoint_answers_loopback_only():
    app = _app()
    async with _client(app, "127.0.0.1") as inside:
        r = await inside.get("/api/chat/stream/active")
        assert (r.status_code, r.json()) == (200, {"active": 0})
    # 经 nginx / 端口转发进来的请求，对端是网桥地址，不是回环地址：一律当作没有这个接口
    for peer in ("10.255.1.1", "172.18.0.1", "203.0.113.9"):
        async with _client(app, peer) as outside:
            r = await outside.get("/api/chat/stream/active")
            assert r.status_code == 404, peer


@pytest.mark.asyncio
async def test_endpoint_ignores_forwarded_headers():
    """请求头是访客自己能填的，不能凭它冒充容器内请求。"""
    app = _app()
    async with _client(app, "10.255.1.1") as outside:
        r = await outside.get(
            "/api/chat/stream/active", headers={"X-Forwarded-For": "127.0.0.1", "X-Real-IP": "127.0.0.1"}
        )
        assert r.status_code == 404


# ---------------------------------------------------------------------------
# deploy/wait-streams-idle.sh —— 用假的 docker 命令驱动
# ---------------------------------------------------------------------------


def _fake_docker(tmp_path: Path, answers: list[str]) -> Path:
    """假 docker：第 N 次被调用时打印 answers[N]（用完后一直重复最后一个）；"FAIL" 表示以非零退出。"""
    bindir = tmp_path / "bin"
    bindir.mkdir()
    (tmp_path / "answers").write_text("\n".join(answers) + "\n")
    (tmp_path / "calls").write_text("")
    script = bindir / "docker"
    script.write_text(
        "#!/usr/bin/env bash\n"
        f'echo "$*" >> "{tmp_path}/calls"\n'
        f'n=$(wc -l < "{tmp_path}/calls")\n'
        f'total=$(wc -l < "{tmp_path}/answers")\n'
        '[ "$n" -gt "$total" ] && n=$total\n'
        f'a=$(sed -n "${{n}}p" "{tmp_path}/answers")\n'
        '[ "$a" = FAIL ] && exit 1\n'
        'echo "$a"\n'
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return bindir


def _run_wait(tmp_path: Path, answers: list[str], max_s: str = "5") -> tuple[subprocess.CompletedProcess, int]:
    bindir = _fake_docker(tmp_path, answers)
    env = {
        **os.environ,
        "PATH": f"{bindir}:{os.environ['PATH']}",
        "STREAM_DRAIN_POLL_S": "0.05",
        "STREAM_DRAIN_MAX_S": max_s,
    }
    proc = subprocess.run(
        ["bash", str(WAIT_SH), "fojin-backend"], env=env, capture_output=True, text=True, timeout=30
    )
    calls = (tmp_path / "calls").read_text().splitlines()
    return proc, len(calls)


def test_wait_returns_at_once_when_idle(tmp_path):
    proc, calls = _run_wait(tmp_path, ["0"])
    assert proc.returncode == 0
    assert calls == 1
    assert proc.stdout == ""  # 平时没有回答在生成：日志里不留一个字


def test_wait_polls_until_answers_finish(tmp_path):
    proc, calls = _run_wait(tmp_path, ["2", "2", "1", "0"])
    assert proc.returncode == 0
    assert calls == 4
    assert "2 条回答正在生成" in proc.stdout
    assert "写完" in proc.stdout


def test_wait_asks_the_named_container(tmp_path):
    _run_wait(tmp_path, ["0"])
    call = (tmp_path / "calls").read_text().splitlines()[0]
    assert call.startswith("exec fojin-backend python -c ")
    assert "/api/chat/stream/active" in call


def test_wait_gives_up_after_the_cap_and_still_exits_zero(tmp_path):
    """一直有人在问时不能把部署永远卡住：到上限就照常重启，并在日志里写明有回答被打断。"""
    proc, calls = _run_wait(tmp_path, ["3"], max_s="1")
    assert proc.returncode == 0
    assert calls >= 2
    assert "3 条" in proc.stderr and "打断" in proc.stderr


def test_wait_proceeds_when_count_is_unavailable(tmp_path):
    """旧版本后端没有这个接口、或容器没在运行：查不到就照旧直接重启，不许让部署失败。"""
    proc, calls = _run_wait(tmp_path, ["FAIL"])
    assert proc.returncode == 0
    assert calls == 1
    assert "查不到" in proc.stdout

    other = tmp_path / "garbage"
    other.mkdir()
    proc, calls = _run_wait(other, ["<html>502</html>"])
    assert proc.returncode == 0
    assert calls == 1


def test_deploy_waits_before_recreating_each_replica():
    """两个副本各等各的，且等待必须排在各自那条重启命令之前。"""
    lines = DEPLOY_SH.read_text().splitlines()

    def index_of(pattern: str) -> int:
        hits = [i for i, line in enumerate(lines) if re.search(pattern, line) and not line.lstrip().startswith("#")]
        assert len(hits) == 1, (pattern, hits)
        return hits[0]

    wait1 = index_of(r"wait-streams-idle\.sh\" fojin-backend\b(?!2)")
    up1 = index_of(r"--force-recreate --wait backend$")
    wait2 = index_of(r"wait-streams-idle\.sh\" fojin-backend2\b")
    up2 = index_of(r"--force-recreate --wait backend2$")
    assert wait1 < up1 < wait2 < up2
