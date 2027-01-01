#!/usr/bin/env bash
#
# 重启某个后端副本之前，先等它手上正在生成的回答写完。
#
#   用法:  deploy/wait-streams-idle.sh <容器名>        （deploy.sh 滚动重启时对两个副本各调一次）
#   环境:  STREAM_DRAIN_MAX_S   最多等多少秒，默认 240
#          STREAM_DRAIN_POLL_S  多久查一次，默认 2
#
# 为什么 (2027-01-01 生产实测): 一条回答要写 1–3 分钟，而容器停止只给 10 秒收尾。部署的滚动重启
# 落在回答生成到一半时，生成任务直接被杀——回答没写完、也没落库，读者页面连着去续传、每次空等
# 60 秒，看上去就是「卡住了」。
#
# 为什么不改成「给容器更长的停止宽限」: 收到停止信号后 uvicorn 立刻不再接新连接，但容器和它的
# 端口转发都还在，这段时间分到这个副本的新请求会失败（POST 不会被 nginx 转给另一个副本）。
# 所以在发停止信号**之前**等：等的时候这个副本照常服务，另一个副本也在，读者无感。
#
# 永远以 0 退出。查不到（旧版本后端没有这个接口、容器没在运行）或等到上限，都照常重启，
# 只把情况写进部署日志——不能因为等回答让部署失败或永远卡住。
# 已知的缝：查到「没有回答在生成」与停止信号送达之间约一两秒，这时新来的提问仍会被打断。
#
set -u

container="${1:?用法: wait-streams-idle.sh <容器名>}"
max_s="${STREAM_DRAIN_MAX_S:-240}"
poll_s="${STREAM_DRAIN_POLL_S:-2}"

# 在容器里问后端自己（接口只认回环地址，见 backend/app/api/chat.py chat_streams_active）
active_streams() {
  docker exec "$container" python -c 'import json, urllib.request; print(json.load(urllib.request.urlopen("http://127.0.0.1:8000/api/chat/stream/active", timeout=3))["active"])' 2>/dev/null
}

start=$SECONDS
announced=false
while :; do
  n="$(active_streams || true)"
  if ! [[ "$n" =~ ^[0-9]+$ ]]; then
    echo "    $container: 查不到正在生成的回答数（旧版本后端没有这个接口，或容器没在运行）— 直接重启。"
    exit 0
  fi
  if [ "$n" -eq 0 ]; then
    if $announced; then
      echo "    $container: 回答都写完了（等了 $((SECONDS - start)) 秒）。"
    fi
    exit 0
  fi
  if ! $announced; then
    echo "    $container: 有 $n 条回答正在生成，等它们写完再重启（最多 ${max_s} 秒）..."
    announced=true
  fi
  if [ $((SECONDS - start)) -ge "$max_s" ]; then
    echo "!!! $container: 等了 ${max_s} 秒仍有 $n 条回答在生成 — 不再等，照常重启，这 $n 条会被打断。" >&2
    exit 0
  fi
  sleep "$poll_s"
done
