"""读诵腔试听样本（音色闸门，技能 buddhist-sutra-tts「先设一道音色闸门」）。

对一部短经（默认心經 text_id=9）按「音色 × 语速 × 句间停顿」出一组 mp3，交使用者试听定夺。
合成只按「音色 × 语速」各跑一次；停顿只改拼接，同一组分片复用，不额外付费。

用法::

    cd backend
    python -m scripts.audio.sample_recite --key-file /mnt/c/Users/lqsxi/Desktop/minimax-key.txt \\
        --voices "Chinese (Mandarin)_Lyrical_Voice" "<另一音色>" --speeds 1.0 0.85 0.75 \\
        --pauses 0 400 800 --out /tmp/recite-samples --copy-to /mnt/c/Users/lqsxi/Desktop/fojin读诵样本

    python -m scripts.audio.sample_recite --key-file ... --list-voices   # 只列中文系统音色

⚠️ 密钥只从文件读，绝不打印。
"""

from __future__ import annotations

import argparse
import re
import shutil
from pathlib import Path

from scripts.audio.build_audio import DEFAULT_API, build_juan, load_key, log
from scripts.audio.tts_minimax import list_voices

BASE = {"model": "speech-2.8-hd", "lang": "zh", "bitrate": "64k", "engine": "minimax"}


def slug(voice: str) -> str:
    return re.sub(r"[^A-Za-z0-9]+", "-", voice).strip("-")[:40]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="读诵腔试听样本")
    ap.add_argument("--key-file", required=True)
    ap.add_argument("--list-voices", action="store_true")
    ap.add_argument("--text-id", type=int, default=9)
    ap.add_argument("--juan", type=int, default=1)
    ap.add_argument("--voices", nargs="+", default=["Chinese (Mandarin)_Lyrical_Voice"])
    ap.add_argument("--speeds", nargs="+", type=float, default=[1.0, 0.85, 0.75])
    ap.add_argument("--pauses", nargs="+", type=int, default=[0, 400, 800])
    ap.add_argument("--out", default="out/recite-samples")
    ap.add_argument("--copy-to", help="把成品 mp3 复制到此目录（如 Windows 桌面）方便试听")
    ap.add_argument("--api-base", default=DEFAULT_API)
    args = ap.parse_args(argv)
    key = load_key(args.key_file)

    if args.list_voices:
        data = list_voices(key)  # 原始结果：{"system_voice": [...], "voice_cloning": [...], ...}
        for v in data.get("system_voice") or []:
            vid = v.get("voice_id", "")
            if "Chinese" in vid or "Mandarin" in vid:
                desc = v.get("description")
                desc = desc[0] if isinstance(desc, list) and desc else (desc or "")
                print(vid, "|", v.get("voice_name", ""), "|", desc)
        return 0

    out = Path(args.out)
    made: list[Path] = []
    for voice in args.voices:
        for speed in args.speeds:
            for pause in args.pauses:
                cfg = {**BASE, "voice_id": voice, "speed": speed, "pause_ms": pause}
                meta = build_juan(cfg, args.text_id, args.juan, args.api_base, out / slug(voice) / f"s{speed}", key)
                src = out / slug(voice) / f"s{speed}" / meta["audio_path"]
                name = f"{slug(voice)}_语速{speed}_停顿{pause}ms.mp3"
                dst = out / name
                shutil.copyfile(src, dst)
                made.append(dst)
                log(f"  → {name}  {meta['duration_ms'] / 1000:.0f} 秒")
    if args.copy_to:
        Path(args.copy_to).mkdir(parents=True, exist_ok=True)
        for p in made:
            shutil.copyfile(p, Path(args.copy_to) / p.name)
        log(f"已复制 {len(made)} 个样本到 {args.copy_to}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
