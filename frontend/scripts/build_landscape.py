"""首页背景画：从 public/landscape-bg.png 生成「白天」「月夜」两张图。

    cd frontend
    uvx --with opencv-python-headless --with pillow --with numpy python scripts/build_landscape.py

产物在 src/assets/：landscape-{day,night}.{avif,webp}。Vite 会给文件名加内容哈希，
换图不用改名、不用清 Cloudflare。需要本机 ffmpeg 带 libaom。

白天：原画里有一群小鸟正好落在文字区，任何屏宽都会有几只穿过字——手机上横穿「11,648」
的逗号，像一道下划线。这里把文字区的小鸟修掉，只留左上四只大的（它们始终在内容列之外）。

月夜：深色主题原先是把同一张浅色画压暗一点，画面停在半亮，浅色字压上去对比度只有
1.0–1.9，靠黑色描边硬撑。这里按亮度曲线整体压到夜里（文字区相对亮度中位约 0.05），
日轮改成月轮；改曲线后要重新量 HomePage 每一类文字的对比度，底线 4.5。

为什么出 10 位 AVIF：夜空是大片暗部渐变，8 位 WebP 会压出方块和色带。WebP 只给不支持
AVIF 的旧浏览器兜底（home.css 里用 @supports 选）。
⚠️ 别用 ImageMagick 的 `convert -quality` 导 WebP：本机实测 85 / 90 / 94 输出字节完全相同，
参数没生效，旧版那张发糊的底图就是这么来的。
"""

import pathlib
import subprocess
import tempfile

import cv2
import numpy as np
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "public/landscape-bg.png"
OUT = ROOT / "src/assets"

# 文字区的小鸟：(中心 x, 中心 y, 半宽, 半高)，原图像素坐标。
BIRDS = [
    (566, 207, 11, 6), (525, 219, 11, 6), (524, 258, 10, 7), (467, 279, 14, 8), (447, 304, 14, 8),
    (519, 298, 12, 7), (548, 322, 13, 7), (590, 301, 8, 7), (598, 318, 7, 7), (637, 286, 8, 5),
    (651, 311, 7, 5), (645, 327, 7, 5), (655, 352, 7, 5), (672, 350, 9, 6), (607, 383, 13, 7),
]  # fmt: skip
# 这两只压在日轮边缘和小山尖上，蒙版要贴着笔画，否则会把轮廓一起抹掉。
BIRDS_ON_EDGE = [(617, 328, 11, 6), (660, 378, 13, 7)]
SUN = (674, 313, 63.5)  # 日轮圆心与半径


def bird_mask(src: np.ndarray, box: tuple[int, int, int, int], grow: int) -> np.ndarray:
    """框内比周围暗的细笔画（黑帽变换）= 鸟。"""
    cx, cy, hw, hh = box
    pad = 8
    y0, y1, x0, x1 = cy - hh - pad, cy + hh + 1 + pad, cx - hw - pad, cx + hw + 1 + pad
    gray = cv2.cvtColor(src[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY)
    hat = cv2.morphologyEx(gray, cv2.MORPH_BLACKHAT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)))
    hit = (hat > 3).astype(np.uint8)
    inside = np.zeros_like(hit)
    inside[pad:-pad, pad:-pad] = 1
    hit = cv2.dilate(hit & inside, np.ones((3, 3), np.uint8), iterations=grow)
    mask = np.zeros(src.shape[:2], np.uint8)
    mask[y0:y1, x0:x1] = hit * 255
    return mask


def make_day(src: np.ndarray) -> np.ndarray:
    out = src.copy()
    for b in BIRDS:
        out = cv2.inpaint(out, bird_mask(src, b, 2), 4, cv2.INPAINT_TELEA)
    for b in BIRDS_ON_EDGE:
        out = cv2.inpaint(out, bird_mask(src, b, 1), 3, cv2.INPAINT_NS)
    return out


def make_night(day: np.ndarray) -> np.ndarray:
    """返回 0–1 浮点 BGR。"""
    lab = cv2.cvtColor(day.astype(np.float32) / 255, cv2.COLOR_BGR2LAB)
    L, a, b = lab[..., 0], lab[..., 1], lab[..., 2]
    h, w = L.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    # 亮度：暗部压得更狠，山的层次还在
    night_l = 100 * 0.315 * np.power(L / 100, 1.7) + 1.5
    # 日轮 → 月轮：只提亮上半，向下随雾淡出；外加一圈很弱的月晕
    sx, sy, sr = SUN
    r = np.hypot(xx - sx, yy - sy)
    disc = np.clip((sr - r) / 1.5, 0, 1) * np.clip((352 - yy) / 60, 0, 1)
    halo = np.exp(-np.square(np.clip(r - 60, 0, None) / 95)) * np.clip((430 - yy) / 160, 0, 1)
    night_l += disc * 7.2 + halo * 3.5
    night_l -= np.clip((240 - yy) / 240, 0, 1) * 9  # 天顶更沉
    # 颜色：橙色天空收成暗暖灰，下半保留一点青绿；与顶栏的暖褐同一色系
    low = np.clip((yy - 330) / 200, 0, 1)
    top = np.clip((330 - yy) / 330, 0, 1)
    night_a = (a * 0.18 * (1 - low) + a * 0.60 * low - 1.0) * (1 - disc * 0.6)
    night_b = (b * 0.24 * (1 - low) + b * 0.42 * low - 2.6 * (1 - low) - 3.6 * top + disc * 5) * (1 - disc * 0.2)
    bgr = cv2.cvtColor(np.dstack([np.clip(night_l, 0, 100), night_a, night_b]).astype(np.float32), cv2.COLOR_LAB2BGR)
    return np.clip(bgr, 0, 1)


def export(name: str, img: np.ndarray, crf: int, webp_quality: int) -> None:
    """img：0–1 浮点 BGR。"""
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        png = pathlib.Path(tmp) / "src.png"
        cv2.imwrite(str(png), (img * 65535 + 0.5).astype(np.uint16))  # 16 位，供 10 位编码
        avif = OUT / f"{name}.avif"
        subprocess.run(
            [
                "ffmpeg", "-loglevel", "error", "-y", "-i", str(png),
                "-vf", "scale=out_color_matrix=bt709:out_range=full:flags=accurate_rnd+full_chroma_int+full_chroma_inp,format=yuv444p10le",
                "-c:v", "libaom-av1", "-still-picture", "1", "-crf", str(crf), "-b:v", "0", "-cpu-used", "1",
                "-color_range", "pc", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "iec61966-2-1",
                str(avif),
            ],  # fmt: skip
            check=True,
        )
    rgb = (img[..., ::-1] * 255 + 0.5).astype(np.uint8)
    webp = OUT / f"{name}.webp"
    Image.fromarray(rgb).save(webp, quality=webp_quality, method=6)
    print(f"{name}: avif {avif.stat().st_size // 1024} KB, webp {webp.stat().st_size // 1024} KB")


def main() -> None:
    src = cv2.imread(str(SRC))[:, :, :3]
    day = make_day(src)
    export("landscape-day", day.astype(np.float32) / 255, crf=13, webp_quality=90)
    export("landscape-night", make_night(day), crf=6, webp_quality=95)


if __name__ == "__main__":
    main()
