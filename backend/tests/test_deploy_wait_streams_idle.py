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
import shutil
import stat
import subprocess
import time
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
    """假 docker：第 N 次被调用时打印 answers[N]（用完后一直重复最后一个）。

    "FAIL" = 以非零退出；"HANG" = 20 秒不返回（docker 守护进程或容器里的 python 挂住）；
    "STUBBORN" = 20 秒不返回且不理会终止信号（较新的 docker 命令行自己接管 SIGTERM）；
    "ORPHAN" = 挂住，并留下一个脱离进程组、还握着输出管道的子进程（超时杀不到它）。"""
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
        '[ "$a" = HANG ] && { sleep 20; exit 0; }\n'
        "[ \"$a\" = STUBBORN ] && { trap '' TERM; sleep 20; exit 0; }\n"
        '[ "$a" = ORPHAN ] && { setsid sleep 20 & sleep 20; exit 0; }\n'
        'echo "$a"\n'
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return bindir


def _run_wait(
    tmp_path: Path, answers: list[str], max_s: str = "5", exec_timeout_s: str = "5"
) -> tuple[subprocess.CompletedProcess, int]:
    bindir = _fake_docker(tmp_path, answers)
    env = {
        **os.environ,
        "PATH": f"{bindir}:{os.environ['PATH']}",
        "STREAM_DRAIN_POLL_S": "0.05",
        "STREAM_DRAIN_MAX_S": max_s,
        "STREAM_DRAIN_EXEC_TIMEOUT_S": exec_timeout_s,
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
    # 查询不许带 X-Forwarded-For：uvicorn 对回环对端采信它，带了就会被当成外部请求而 404
    assert "Forwarded" not in call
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


def test_one_failed_query_mid_wait_does_not_end_the_wait(tmp_path):
    """已经查到有回答在生成之后，后端一时忙（查询超时）不能当成「没有回答了」而放行重启。"""
    proc, calls = _run_wait(tmp_path, ["2", "FAIL", "garbage", "1", "0"])
    assert proc.returncode == 0
    assert calls == 5
    assert "写完" in proc.stdout
    assert proc.stderr == ""


def test_repeated_failed_queries_mid_wait_end_it_with_the_real_reason(tmp_path):
    """连续查不到就不再等——但日志要说是「中途查不到」，不能说成「旧版本没有这个接口」把排查带偏。"""
    proc, calls = _run_wait(tmp_path, ["2", "FAIL"])
    assert proc.returncode == 0
    assert calls == 4  # 1 次查到 + 连续 3 次查不到
    assert "连续 3 次查不到" in proc.stderr and "2 条" in proc.stderr
    assert "旧版本" not in proc.stdout + proc.stderr


def test_hung_docker_exec_cannot_stall_the_deploy(tmp_path):
    """docker exec 自己不返回时（守护进程卡住、容器内存顶满起不来 python），上限管不到它——必须自带超时。"""
    started = time.monotonic()
    proc, calls = _run_wait(tmp_path, ["HANG"], exec_timeout_s="1")
    assert proc.returncode == 0
    assert calls == 1
    assert time.monotonic() - started < 10  # 假 docker 要睡 20 秒
    assert "查不到" in proc.stdout


def test_docker_exec_that_ignores_sigterm_is_killed(tmp_path):
    """光有超时不够：进程不理会终止信号时，timeout 发完信号就干等它自己结束。必须到点强杀。"""
    started = time.monotonic()
    proc, calls = _run_wait(tmp_path, ["STUBBORN"], exec_timeout_s="1")
    assert proc.returncode == 0
    assert calls == 1
    assert time.monotonic() - started < 12  # 1 秒超时 + 2 秒后强杀，而不是 20 秒
    assert "查不到" in proc.stdout


def test_leftover_child_holding_the_pipe_cannot_stall_the_deploy(tmp_path):
    """被杀的查询留下的子进程若还握着输出管道，用 $(…) 接输出会一直等到它结束。

    CI 上实际发生过：那里的 timeout 强杀时不连带子进程，脚本多等了 20 秒。输出必须写文件。"""
    started = time.monotonic()
    proc, calls = _run_wait(tmp_path, ["ORPHAN"], exec_timeout_s="1")
    assert proc.returncode == 0
    assert calls == 1
    assert time.monotonic() - started < 12
    assert "查不到" in proc.stdout


@pytest.mark.parametrize("bad", ["0", "abc", "99999999999999999999"])
def test_bad_exec_timeout_falls_back_to_default(tmp_path, bad):
    """单次查询超时填 0（timeout 0 = 不限时）或填错：退回默认，不能变成没有超时。"""
    script = WAIT_SH.read_text()
    assert "timeout -k" in script
    proc, calls = _run_wait(tmp_path, ["1", "0"], exec_timeout_s=bad)
    assert proc.returncode == 0 and calls == 2
    assert proc.stderr == ""


def test_huge_cap_value_falls_back_to_default(tmp_path):
    """20 位以上的数过得了「是不是数字」的检查，但 bash 比较会溢出报错——等于没有上限。"""
    proc, calls = _run_wait(tmp_path, ["1", "0"], max_s="99999999999999999999")
    assert proc.returncode == 0 and calls == 2
    assert "最多 240 秒" in proc.stdout
    assert "integer expression expected" not in proc.stderr


def test_non_gnu_date_does_not_disable_the_cap(tmp_path):
    """date 不认 %3N 时输出不是纯数字；算术报错会让上限判断恒假、一直有回答时永远不退出。"""
    bindir = tmp_path / "datebin"
    bindir.mkdir()
    fake_date = bindir / "date"
    fake_date.write_text(
        "#!/usr/bin/env bash\n"
        'case "$1" in\n'
        '  +%s%3N) echo "$(/bin/date +%s)3N" ;;\n'
        '  *) exec /bin/date "$@" ;;\n'
        "esac\n"
    )
    fake_date.chmod(fake_date.stat().st_mode | stat.S_IXUSR)
    docker_bin = _fake_docker(tmp_path, ["2"])
    env = {
        **os.environ,
        "PATH": f"{bindir}:{docker_bin}:{os.environ['PATH']}",
        "STREAM_DRAIN_POLL_S": "0.2",
        "STREAM_DRAIN_MAX_S": "2",
    }
    proc = subprocess.run(["bash", str(WAIT_SH), "fojin-backend"], env=env, capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0
    assert "打断" in proc.stderr
    assert "value too great" not in proc.stderr and "integer expression" not in proc.stderr


def test_missing_timeout_command_is_reported_as_such(tmp_path):
    """没有 timeout 命令时不等（不冒卡死部署的险），但日志要说真实原因，不能说成旧版本没有接口。"""
    bindir = tmp_path / "onlybash"
    bindir.mkdir()
    for tool in ("bash", "env", "date", "sleep"):
        found = shutil.which(tool)
        assert found, tool
        (bindir / tool).symlink_to(found)
    proc = subprocess.run(
        [shutil.which("bash"), str(WAIT_SH), "fojin-backend"],
        env={"PATH": str(bindir)},
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0
    assert "没有 timeout 命令" in proc.stderr
    assert "旧版本" not in proc.stdout + proc.stderr


def test_hung_docker_exec_mid_wait_is_bounded_too(tmp_path):
    started = time.monotonic()
    proc, _calls = _run_wait(tmp_path, ["1", "HANG"], exec_timeout_s="1", max_s="60")
    assert proc.returncode == 0
    assert time.monotonic() - started < 15  # 3 次各 1 秒超时，而不是 3×20 秒或等满 60 秒
    assert "连续 3 次查不到" in proc.stderr


@pytest.mark.parametrize("bad", ["abc", "1.5", "", "-3"])
def test_bad_cap_value_falls_back_to_default_instead_of_disabling_the_cap(tmp_path, bad):
    """上限填错不能变成「没有上限」：一直有人问时部署会永远不走。"""
    proc, calls = _run_wait(tmp_path, ["1", "0"], max_s=bad)
    assert proc.returncode == 0
    assert calls == 2
    assert "最多 240 秒" in proc.stdout
    assert "integer expression expected" not in proc.stderr


def test_deploy_survives_a_missing_or_broken_wait_script():
    """等待只是锦上添花：脚本丢了、坏了都不许让部署失败（deploy.sh 是 set -e）。"""
    calls = [
        line.strip()
        for line in DEPLOY_SH.read_text().splitlines()
        if "wait-streams-idle.sh" in line and not line.lstrip().startswith("#")
    ]
    assert len(calls) == 2
    assert all(c.endswith("|| true") for c in calls), calls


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
