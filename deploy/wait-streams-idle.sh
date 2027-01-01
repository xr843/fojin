#!/usr/bin/env bash
#
# 重启某个后端副本之前，先等它手上正在生成的回答写完。
#
#   用法:  deploy/wait-streams-idle.sh <容器名>        （deploy.sh 滚动重启时对两个副本各调一次）
#   环境:  STREAM_DRAIN_MAX_S           最多等多少秒（整数），默认 240
#          STREAM_DRAIN_POLL_S          多久查一次，默认 2
#          STREAM_DRAIN_EXEC_TIMEOUT_S  单次查询最多等多少秒（整数），默认 10
#
# 为什么 (2027-01-01 生产实测): 一条回答要写 1–3 分钟，而容器停止只给 10 秒收尾。部署的滚动重启
# 落在回答生成到一半时，生成任务直接被杀——回答没写完、也没落库，读者页面连着去续传、每次空等
# 60 秒，看上去就是「卡住了」。
#
# 为什么不改成「给容器更长的停止宽限」: 收到停止信号后 uvicorn 立刻不再接新连接，但容器和它的
# 端口转发都还在，这段时间分到这个副本的新请求会失败（POST 不会被 nginx 转给另一个副本）。
# 所以在发停止信号**之前**等：等的时候这个副本照常服务，另一个副本也在，读者无感。
#
# 永远以 0 退出，且一定会退出：查不到（旧版本后端没有这个接口、容器没在运行）或等到上限，
# 都照常重启，只把情况写进部署日志——不能因为等回答让部署失败或永远卡住。
#   - 第一次就查不到：立刻放行（旧版本后端每次都是这样，不能白等）；
#   - 已经查到有回答在生成之后，偶尔一次查不到（后端一时忙、超时）不算数，连续 3 次才放行；
#   - 单次查询自带超时：docker 或容器里的 python 挂住时，上限照样管得住。
#
# 代价：等待期间部署停在半路。deploy.sh 里前端先于后端更新，所以「前端已新、后端还旧」以及
# 「一个副本新、一个副本旧」的时间，从原来的几十秒变成最长各 STREAM_DRAIN_MAX_S 秒。
# 已知的缝：查到「没有回答在生成」与停止信号送达之间约一两秒，这时新来的提问仍会被打断。
# 只数 /api/chat/stream 的回答；研究页、划选释义等其它调用模型的请求不在其内，重启时照旧被打断。
#
set -u

container="${1:?用法: wait-streams-idle.sh <容器名>}"

# 填错的值一律退回默认：上限失效 = 一直有人问时部署永远不走。
# 整数最多 6 位（再长 bash 比较会溢出报错、等于没有上限）；单次查询超时不许为 0（timeout 0 = 不限时）。
int_or() { [[ "$1" =~ ^[0-9]{1,6}$ ]] && echo "$1" || echo "$2"; }
pos_int_or() { [[ "$1" =~ ^[0-9]{1,6}$ ]] && [ "$1" -ge 1 ] && echo "$1" || echo "$2"; }
num_or() { [[ "$1" =~ ^[0-9]{1,6}(\.[0-9]{1,3})?$ ]] && echo "$1" || echo "$2"; }
max_s="$(int_or "${STREAM_DRAIN_MAX_S:-}" 240)"
poll_s="$(num_or "${STREAM_DRAIN_POLL_S:-}" 2)"
exec_timeout_s="$(pos_int_or "${STREAM_DRAIN_EXEC_TIMEOUT_S:-}" 10)"

# 没有 timeout 命令就没法给查询设超时——宁可不等，也不冒把部署卡死的险；日志写明真实原因
if ! command -v timeout >/dev/null 2>&1; then
  echo "!!! $container: 这台机器没有 timeout 命令，没法安全地查询正在生成的回答数 — 不等，直接重启。" >&2
  exit 0
fi
# 已经在等的时候，连续这么多次查不到才放行
MAX_MISSES=3

# 在容器里问后端自己（接口只认回环地址，见 backend/app/api/chat.py chat_streams_active）
# -k 2：到点先发终止信号，2 秒后还不退出就强杀（docker 命令行不理会终止信号时，光有超时没用）。
# 输出写临时文件而不是用 $(…) 接管道：被强杀的命令若留下还握着管道的子进程，$(…) 会一直等到它结束
# （CI 上的 coreutils 强杀时不连带子进程，实测多等了 20 秒）；写文件就只等 timeout 自己返回。
out="$(mktemp 2>/dev/null)" || out=""
if [ -z "$out" ]; then
  echo "!!! $container: 建不了临时文件，没法查询正在生成的回答数 — 不等，直接重启。" >&2
  exit 0
fi
trap 'rm -f "$out"' EXIT
active_streams() {
  : > "$out"
  timeout -k 2 "$exec_timeout_s" docker exec "$container" python -c 'import json, urllib.request; print(json.load(urllib.request.urlopen("http://127.0.0.1:8000/api/chat/stream/active", timeout=3))["active"])' > "$out" 2>/dev/null || return 1
  cat "$out"
}

# 用毫秒算经过的时间：bash 的 $SECONDS 在整秒处跳，起点落在秒尾时会少等将近一秒
# %3N 只有 GNU date 认；别的 date 输出的不是纯数字，退回按整秒算（否则算术报错、上限失效）
now_ms() {
  local t
  t="$(date +%s%3N)"
  [[ "$t" =~ ^[0-9]+$ ]] || t="$(date +%s)000"
  echo "$t"
}
start_ms="$(now_ms)"
elapsed_s() { echo $(( ($(now_ms) - start_ms) / 1000 )); }

announced=false
misses=0
last_n=0
while :; do
  n="$(active_streams || true)"
  if [[ "$n" =~ ^[0-9]+$ ]]; then
    misses=0
    last_n="$n"
    if [ "$n" -eq 0 ]; then
      if $announced; then
        echo "    $container: 回答都写完了（等了 $(elapsed_s) 秒）。"
      fi
      exit 0
    fi
    if ! $announced; then
      echo "    $container: 有 $n 条回答正在生成，等它们写完再重启（最多 ${max_s} 秒）..."
      announced=true
    fi
  elif ! $announced; then
    echo "    $container: 查不到正在生成的回答数（旧版本后端没有这个接口、容器没在运行，或后端没响应）— 直接重启。"
    exit 0
  else
    misses=$((misses + 1))
    if [ "$misses" -ge "$MAX_MISSES" ]; then
      echo "!!! $container: 等待中连续 ${MAX_MISSES} 次查不到回答数（后端没响应或查询超时）— 不再等，照常重启，上次查到还有 $last_n 条在生成。" >&2
      exit 0
    fi
  fi
  if [ "$(elapsed_s)" -ge "$max_s" ]; then
    echo "!!! $container: 等了 $(elapsed_s) 秒（上限 ${max_s} 秒）仍有 $last_n 条回答在生成 — 不再等，照常重启，这 $last_n 条会被打断。" >&2
    exit 0
  fi
  sleep "$poll_s"
done
