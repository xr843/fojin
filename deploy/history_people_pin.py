#!/usr/bin/env python3
"""百度主动推送的置顶清单：佛教史长卷人物独立页（/history/people/<DILA 编号>），按重要程度排。

新页没有访问量，按 Umami 访问量排的推送名单永远轮不到它们；baidu-push-cron.sh 每天先从这份清单
推几条（--pin-share），其余额度照旧。顺序：导览里有行迹的人 → 其他有行迹的人（站多的在前）→ 有本传的人。
宿主机 Python 3.6 跑（cron 在宿主机），只用标准库。2026-11-29。

用法：python3 deploy/history_people_pin.py [仓库根] > data/baidu-push/pin.txt
"""

import json
import os
import sys

root = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
pub = os.path.join(root, "frontend", "public")
people = json.load(open(os.path.join(pub, "history-people.json"), encoding="utf-8"))["people"]
journeys = json.load(open(os.path.join(pub, "history-journeys.json"), encoding="utf-8")).get("journeys", {})
tours = json.load(open(os.path.join(root, "frontend", "src", "data", "historyTours.json"), encoding="utf-8"))["tours"]
in_tour = {st["id"] for t in tours for st in t["steps"]}


def rank(p):
    j = journeys.get(p["id"])
    if j and p["id"] in in_tour:
        return (0, -len(j["stops"]))
    if j:
        return (1, -len(j["stops"]))
    if p.get("bios"):
        return (2, 0)
    return (3, 0)


for p in sorted(people, key=rank):
    print("https://fojin.app/history/people/" + p["id"])
