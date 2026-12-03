"""真实提问评测集的抽样规则：名额按占比、每人上限、纠错信号。"""

from collections import Counter

from eval.real_set import CORRECTION_RE, allocate, pick


def test_allocate_follows_pool_shares_and_sums_to_n():
    q = allocate({"paste": 200, "followup": 500, "first": 300}, 120)
    assert q == {"paste": 24, "followup": 60, "first": 36}
    assert sum(allocate({"a": 1, "b": 1, "c": 1}, 10).values()) == 10


def test_pick_caps_each_user_and_each_category():
    cands = [{"msg_id": i, "user_id": 650, "category": "followup"} for i in range(10)]
    cands += [{"msg_id": 100 + i, "user_id": i, "category": "followup"} for i in range(5)]
    cands += [{"msg_id": 200, "user_id": 9, "category": "paste"}]
    got = pick(cands, {"followup": 6, "paste": 5}, per_user=3)
    assert Counter(c["user_id"] for c in got)[650] == 3  # 重度用户最多 3 题
    assert sum(c["category"] == "followup" for c in got) == 6
    assert sum(c["category"] == "paste" for c in got) == 1


def test_per_user_cap_is_shared_with_the_hard_picks():
    taken: Counter = Counter()
    first = pick([{"msg_id": i, "user_id": 1, "category": "first"} for i in range(5)], {"first": 5}, 3, taken)
    more = pick([{"msg_id": 9, "user_id": 1, "category": "first"}], {"first": 5}, 3, taken)
    assert len(first) == 3 and more == []


def test_correction_signal():
    for s in ["这里是不是错了", "我觉得不对", "这个观点到底是谁提出的", "有理论的依据吗", "原文没有这句"]:
        assert CORRECTION_RE.search(s), s
    for s in ["那第二句怎么理解", "请继续讲下一段", "谢谢"]:
        assert not CORRECTION_RE.search(s), s
