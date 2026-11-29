"""合成编排的哈希分层。

一个文件名要同时满足两个互相冲突的要求：

* **换编码参数必须换 URL** —— `/audio/` 段发的是
  `Cache-Control: immutable, max-age=31536000`，同名文件在 Cloudflare 边缘
  能活一年。不换名就等于改了个寂寞。
* **换编码参数绝不能重新合成** —— MiniMax 是非确定性的（实测同句同参数
  三次：8.01 / 8.82 / 9.30 秒，极差 14.8%）。心經 H 版是使用者逐轮听审
  才通过的，重合成就是把它扔了重赌一次。

所以哈希必须分两层：``synth_hash`` 只由合成参数决定、给 ``.parts`` 目录命名，
保证断点续传能命中已有 WAV；``content_hash`` 再叠上编码参数、给 mp3 命名。
两者混成一个，二选一必然失败其中之一。
"""

from scripts.audio.build_audio import content_hash_of, synth_hash_of

CFG = {
    "voice_id": "Chinese (Mandarin)_Lyrical_Voice",
    "model": "speech-2.8-hd",
    "speed": 1.0,
    "bitrate": "64k",
}
RAW = "般若波羅蜜多心經\n唐三藏法師玄奘譯\n觀自在菩薩行深般若波羅蜜多時"
PRON = ["般若/(bo1)(re3)", "波羅蜜/(bo1)(luo2)(mi4)"]


def test_bitrate_does_not_change_synth_hash() -> None:
    """⭐ 换码率不能动 synth_hash —— 动了 .parts 目录就找不到，会重新调 API。"""
    a = synth_hash_of(CFG, RAW, PRON)
    b = synth_hash_of({**CFG, "bitrate": "128k"}, RAW, PRON)
    assert a == b


def test_bitrate_does_change_content_hash() -> None:
    """⭐ 换码率必须换 content_hash —— 不换名 Cloudflare 会供一年旧文件。"""
    a = content_hash_of(synth_hash_of(CFG, RAW, PRON), CFG)
    b = content_hash_of(synth_hash_of(CFG, RAW, PRON), {**CFG, "bitrate": "128k"})
    assert a != b


def test_synth_hash_is_blind_to_encoding_only_keys() -> None:
    """合成层不该看见任何编码参数，否则以后加一个就断一次续传。"""
    base = synth_hash_of(CFG, RAW, PRON)
    for extra in ({"bitrate": "48k"}, {"sample_rate": 44100}, {"channels": 2}):
        assert synth_hash_of({**CFG, **extra}, RAW, PRON) == base


def test_text_change_moves_both_hashes() -> None:
    """经文改了，音频就过期了 —— 两层都必须变。"""
    s1, s2 = synth_hash_of(CFG, RAW, PRON), synth_hash_of(CFG, RAW + "，照見五蘊皆空", PRON)
    assert s1 != s2
    assert content_hash_of(s1, CFG) != content_hash_of(s2, CFG)


def test_pronunciation_change_moves_both_hashes() -> None:
    """补词典是最常见的重生成场景 —— 早期版本只 hash 正文，hash 纹丝不动。"""
    s1 = synth_hash_of(CFG, RAW, PRON)
    s2 = synth_hash_of(CFG, RAW, [*PRON, "罣礙/(gua4)(ai4)"])
    assert s1 != s2
    assert content_hash_of(s1, CFG) != content_hash_of(s2, CFG)


def test_voice_and_speed_move_both_hashes() -> None:
    for change in ({"voice_id": "other"}, {"speed": 0.9}, {"model": "speech-2.6"}):
        s = synth_hash_of({**CFG, **change}, RAW, PRON)
        assert s != synth_hash_of(CFG, RAW, PRON)


def test_hashes_are_hex_sha256() -> None:
    """入库字段是 String(64)，非 64 位十六进制会被截断或报错。"""
    s = synth_hash_of(CFG, RAW, PRON)
    c = content_hash_of(s, CFG)
    for h in (s, c):
        assert len(h) == 64
        assert all(ch in "0123456789abcdef" for ch in h)


# ---- 读诵腔的句间停顿（2026-11-29，「可以跟着诵」）----


def test_pause_does_not_change_synth_hash() -> None:
    """⭐ 停顿只改拼接：换停顿长度不能让已合成的 WAV 分片失联、重新付费。"""
    assert synth_hash_of(CFG, RAW, PRON) == synth_hash_of({**CFG, "pause_ms": 600}, RAW, PRON)


def test_pause_changes_content_hash_but_zero_is_identity() -> None:
    """有停顿的成品必须换 URL；pause_ms=0 与不写完全一致（已上线心經的 URL 不能变）。"""
    s = synth_hash_of(CFG, RAW, PRON)
    assert content_hash_of(s, {**CFG, "pause_ms": 600}) != content_hash_of(s, CFG)
    assert content_hash_of(s, {**CFG, "pause_ms": 0}) == content_hash_of(s, CFG)


def _write_wav(path, ms, rate=32000):
    import contextlib
    import wave

    with contextlib.closing(wave.open(str(path), "wb")) as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"\x01\x00" * int(rate * ms / 1000))


def test_build_juan_inserts_pause_between_segments_and_shifts_cues(tmp_path, monkeypatch) -> None:
    import scripts.audio.build_audio as ba

    raw = "般若波羅蜜多心經\n\n觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空，度一切苦厄。\n\n舍利子，色不異空，空不異色，色即是空，空即是色，受想行識亦復如是。"
    monkeypatch.setattr(ba, "fetch_juan", lambda *a, **k: raw)

    def fake_synth(text, out, **kw):
        _write_wav(out, 1000)  # 每段 1 秒
        return {"usage_characters": len(text)}

    monkeypatch.setattr(ba, "synthesize", fake_synth)
    captured = {}

    def fake_concat(parts, out_path, bitrate="64k"):
        captured["parts"] = [p.name for p in parts]
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_bytes(b"ID3")

    monkeypatch.setattr(ba, "concat_to_mp3", fake_concat)

    meta = ba.build_juan({**CFG, "pause_ms": 500}, 9, 1, "http://x", tmp_path, key="k")
    n = len(meta["cues"])
    assert n >= 2
    # 段与段之间各一段静音，最后一段之后没有
    assert captured["parts"].count("silence-500.wav") == n - 1
    assert not captured["parts"][-1].startswith("silence")
    # 第 k 段的起点 = k × (1 秒语音 + 0.5 秒停顿)
    assert [c["time_ms"] for c in meta["cues"]] == [k * 1500 for k in range(n)]
    assert meta["duration_ms"] == n * 1000 + (n - 1) * 500


def test_build_juan_without_pause_has_no_silence(tmp_path, monkeypatch) -> None:
    import scripts.audio.build_audio as ba

    monkeypatch.setattr(ba, "fetch_juan", lambda *a, **k: "般若波羅蜜多心經\n\n觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空，度一切苦厄。")
    monkeypatch.setattr(ba, "synthesize", lambda text, out, **kw: (_write_wav(out, 1000), {"usage_characters": 1})[1])
    captured = {}
    monkeypatch.setattr(ba, "concat_to_mp3", lambda parts, out, bitrate="64k": (captured.setdefault("p", [p.name for p in parts]), out.parent.mkdir(parents=True, exist_ok=True), out.write_bytes(b"ID3")))
    ba.build_juan(CFG, 9, 1, "http://x", tmp_path, key="k")
    assert not any(n.startswith("silence") for n in captured["p"])


def test_rate_limit_is_retried_other_errors_are_not(monkeypatch) -> None:
    import scripts.audio.build_audio as ba

    monkeypatch.setattr(ba, "RATE_LIMIT_WAIT_S", 0)
    calls = {"n": 0}

    def flaky(text, out, **kw):
        calls["n"] += 1
        if calls["n"] < 3:
            raise RuntimeError("MiniMax 返回错误 1002: rate limit exceeded(RPM)")
        return {"usage_characters": 1}

    monkeypatch.setattr(ba, "synthesize", flaky)
    assert ba._synthesize_with_backoff("x", "o")["usage_characters"] == 1
    assert calls["n"] == 3

    def broken(text, out, **kw):
        raise RuntimeError("MiniMax 返回错误 2013: invalid params")

    monkeypatch.setattr(ba, "synthesize", broken)
    import pytest

    with pytest.raises(RuntimeError, match="2013"):
        ba._synthesize_with_backoff("x", "o")


# ---- 课诵覆盖：截止句 + 课诵本补段（2026-11-29 阿彌陀經）----

AMI_RAW = (
    "佛說阿彌陀經\n姚秦龜茲三藏鳩摩羅什譯\n\n如是我聞：一時，佛在舍衛國祇樹給孤\n獨園，與大比丘僧俱。\n\n"
    # 咒名里的「無量壽佛」在正文先出现——高亮必须落在卷末的咒，不能落在这里
    "上方世界，有梵音佛、宿王佛、無量壽佛、無量相佛，如是等恒河沙數諸佛。\n\n"
    "佛說此經已，舍利弗及諸比丘，聞佛所說，歡喜\n信受，作禮而去。\n\n"
    "無量壽佛　說往生淨土呪：\n\n南無阿彌多\n婆夜　莎婆訶\n\n誦此呪者，阿彌陀佛常住其頂。\n"
)
RECITE = {
    "end_after": "作禮而去。",
    "append": [{"text": "南無阿彌多婆夜，哆他伽多夜，娑婆訶。", "highlight_from": "無量壽佛", "highlight_to": "莎婆訶"}],
}


def test_recite_cuts_after_marker_and_appends_liturgical_text() -> None:
    from scripts.audio.build_audio import apply_recite
    from scripts.audio.segment import split_content

    segs = apply_recite(AMI_RAW, split_content(AMI_RAW), RECITE)
    spoken = "".join(s.text for s in segs)
    assert "作禮而去" in spoken
    assert "誦此呪者" not in spoken  # 附记不念
    last = segs[-1]
    assert last.text == RECITE["append"][0]["text"]  # 念课诵本
    # 高亮落在 CBETA 原文卷末的咒上：整段在截止句之后，不能从正文里先出现的「無量壽佛」起
    cut = AMI_RAW.find("作禮而去。") + len("作禮而去。")
    span = AMI_RAW[last.char_start:last.char_end]
    assert last.char_start >= cut
    assert span.startswith("無量壽佛　說往生淨土呪") and span.endswith("莎婆訶")
    assert "上方世界" not in span
    # 截止句之后、咒之前的 CBETA 文字一段都不念
    assert all(s.char_end <= AMI_RAW.find("作禮而去。") + len("作禮而去。") for s in segs[:-1])


def test_recite_is_in_synth_hash_but_absent_recite_keeps_old_hash() -> None:
    a = synth_hash_of(CFG, RAW, PRON)
    assert synth_hash_of(CFG, RAW, PRON, None) == a  # 已上线心經 / 金剛經不变
    assert synth_hash_of(CFG, RAW, PRON, RECITE) != a


def test_recite_end_marker_missing_fails_loudly() -> None:
    import pytest

    from scripts.audio.build_audio import apply_recite
    from scripts.audio.segment import split_content

    with pytest.raises(RuntimeError, match="找不到"):
        apply_recite(AMI_RAW, split_content(AMI_RAW), {"end_after": "不存在的句子。"})
