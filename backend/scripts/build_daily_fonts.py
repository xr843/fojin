"""今日经句的字体，两种：

1. 整池两份（/daily 页与分享图用）：只含经句池（繁简两套字形）里用到的字，共约 270 KB。
2. 每句一份（首页「今日经句」用）：只含那一句的字，5–10 KB。首页一天只显示一句，
   为二十来个字下 270 KB，慢网下毛笔字要十几秒才换上来（2026-12-17 实测）。

- 简体界面：马善政毛笔楷书（Ma Shan Zheng，SIL OFL 1.1，与站名「佛津」同一支毛笔体）。
  它是 GB2312 字量的字体，没有繁体字形，标点又宽又居中，所以只收汉字、不收标点；
  标点落到下面的文楷上。
- 繁体界面 + 全部标点：霞鹜文楷（LXGW WenKai，SIL OFL 1.1），繁简齐全。

改了 dailyPassages.json / dailyFestivals.json 就重跑本脚本。整池两份的文件名带版本号
（Cloudflare 按扩展名缓存 .woff2、部署后仍会发旧文件，见 fonts.css 注释），字表变了就把
VERSION 加一；每句一份的文件名是内容哈希，不用管版本，没人引用的旧文件脚本会删掉。

用法（字体原文件放在 E 盘中转目录，不进仓库）：
    cd frontend && node scripts/daily_font_chars.mjs > /tmp/chars.json && cd ..
    uvx --from fonttools --with brotli --with freetype-py python backend/scripts/build_daily_fonts.py /mnt/e/transfer/fonts-daily /tmp/chars.json
"""

import ctypes
import hashlib
import io
import json
import pathlib
import sys

import freetype
from fontTools import subset
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

VERSION = 2
ROOT = pathlib.Path(__file__).resolve().parents[2]
PUBLIC = ROOT / "frontend/public/fonts"
MANIFEST = ROOT / "frontend/src/data/dailyFontGlyphs.json"
PUNCT = "，。；：？！、“”「」"

DATA = ROOT / "frontend/src/data"
PER_PASSAGE_DIR = PUBLIC / "daily"
PER_PASSAGE_MANIFEST = DATA / "dailyPassageFonts.json"


# 毛笔体没有的字（「涅槃」的槃、「罣礙」的罣）：从文楷借字形，加粗、略缩到毛笔体的字面大小，
# 免得夹在毛笔字中间显得又细又大。比直接让浏览器回落到文楷协调得多（对比图看过）。
BORROW_STRENGTH = 25  # 加粗量（字体单位，UPM 1000）；70 过粗、40 偏粗，对比图定 25
BORROW_SCALE = 0.91  # 毛笔体字面约 -72..777，文楷约 -104..829


def borrow_glyphs(font: TTFont, donor_path: pathlib.Path, chars: str) -> None:
    face = freetype.Face(str(donor_path))
    cmap_tables = [t for t in font["cmap"].tables if t.isUnicode()]
    cx, cy = 500, 350
    for ch in chars:
        face.load_char(ch, freetype.FT_LOAD_NO_SCALE | freetype.FT_LOAD_NO_HINTING)
        outline = face.glyph.outline
        freetype.raw.FT_Outline_Embolden(ctypes.byref(outline._FT_Outline), BORROW_STRENGTH)
        outline = face.glyph.outline
        pen = TTGlyphPen(None)
        tp = TransformPen(pen, (BORROW_SCALE, 0, 0, BORROW_SCALE, cx * (1 - BORROW_SCALE), cy * (1 - BORROW_SCALE)))
        start = 0
        pts, tags = outline.points, outline.tags
        for end in outline.contours:
            contour = list(zip(pts[start : end + 1], tags[start : end + 1], strict=True))
            start = end + 1
            # TrueType 轮廓只有二次点：on-curve 标记位 1；起点取第一个 on-curve
            k = next(i for i, (_, t) in enumerate(contour) if t & 1)
            contour = contour[k:] + contour[:k]
            tp.moveTo(contour[0][0])
            offs = []
            for pt, tag in contour[1:]:
                if tag & 1:
                    tp.qCurveTo(*offs, pt) if offs else tp.lineTo(pt)
                    offs = []
                else:
                    offs.append(pt)
            if offs:
                tp.qCurveTo(*offs, contour[0][0])
            tp.closePath()
        name = f"borrow_{ord(ch):04X}"
        font.setGlyphOrder([*font.getGlyphOrder(), name])
        glyph = pen.glyph()
        glyph.coordinates.toInt()
        glyph.recalcBounds(font["glyf"])
        font["glyf"][name] = glyph
        font["hmtx"][name] = (1000, glyph.xMin)
        for t in cmap_tables:
            t.cmap[ord(ch)] = name
    font["maxp"].numGlyphs = len(font.getGlyphOrder())


def build(src: pathlib.Path, chars: str, out: pathlib.Path, donor: pathlib.Path | None = None) -> None:
    opts = subset.Options()
    opts.flavor = "woff2"
    opts.layout_features = ["*"]
    opts.name_IDs = ["*"]
    font = subset.load_font(str(src), opts)
    if donor is not None:
        have = font.getBestCmap()
        borrow_glyphs(font, donor, "".join(c for c in chars if ord(c) not in have))
    cmap = font.getBestCmap()
    missing = [c for c in chars if ord(c) not in cmap]
    if missing:
        sys.exit(f"{src.name} 缺字：{''.join(missing)}")
    s = subset.Subsetter(opts)
    s.populate(text=chars)
    s.subset(font)
    subset.save_font(font, str(out), opts)
    print(f"{out.name}: {len(chars)} 字, {out.stat().st_size // 1024} KB")


def copy_glyphs(font: TTFont, donor: TTFont, chars: str) -> None:
    """把 donor 里这些字的字形原样搬进 font（两支字体都是 UPM 1000），覆盖原有映射。"""
    glyph_set, donor_cmap = donor.getGlyphSet(), donor.getBestCmap()
    for ch in chars:
        pen = TTGlyphPen(None)
        glyph_set[donor_cmap[ord(ch)]].draw(pen)
        name = f"punct_{ord(ch):04X}"
        font.setGlyphOrder([*font.getGlyphOrder(), name])
        font["glyf"][name] = pen.glyph()
        font["hmtx"][name] = donor["hmtx"][donor_cmap[ord(ch)]]
        for t in font["cmap"].tables:
            if t.isUnicode():
                t.cmap[ord(ch)] = name
    font["maxp"].numGlyphs = len(font.getGlyphOrder())


def subset_bytes(font: TTFont, chars: str) -> bytes:
    opts = subset.Options()
    opts.flavor = "woff2"
    opts.layout_features = ["*"]  # 与整池那两份一致，标点间的挤压（kern 等）才会一样
    opts.name_IDs = []
    opts.notdef_outline = False
    s = subset.Subsetter(opts)
    s.populate(text=chars)
    s.subset(font)
    buf = io.BytesIO()
    font.flavor = "woff2"
    font.save(buf)
    return buf.getvalue()


def build_per_passage(brush_src: pathlib.Path, kai_src: pathlib.Path) -> None:
    """每句两份：简体界面毛笔（标点用文楷），繁体界面文楷。清单按经句池原来的顺序对齐。"""
    # recalcTimestamp=False：默认会把生成时间写进文件，内容没变哈希也会变
    brush_base = TTFont(str(brush_src), recalcTimestamp=False)
    texts = {f: json.loads((DATA / f).read_text(encoding="utf-8")) for f in ("dailyPassages.json", "dailyFestivals.json")}
    hans_all = {c for pool in texts.values() for p in pool for c in p["text_hans"] if c not in PUNCT}
    borrow_glyphs(brush_base, kai_src, "".join(sorted(c for c in hans_all if ord(c) not in brush_base.getBestCmap())))
    copy_glyphs(brush_base, TTFont(str(kai_src)), PUNCT)
    prepared = io.BytesIO()
    brush_base.save(prepared)

    PER_PASSAGE_DIR.mkdir(exist_ok=True)
    written: set[str] = set()

    def emit(source: pathlib.Path | io.BytesIO, text: str) -> str:
        if isinstance(source, io.BytesIO):
            source.seek(0)
        font = TTFont(source if isinstance(source, io.BytesIO) else str(source), recalcTimestamp=False)
        missing = [c for c in text if ord(c) not in font.getBestCmap()]
        if missing:
            sys.exit(f"缺字：{''.join(missing)}（{text}）")
        data = subset_bytes(font, text)
        name = hashlib.sha256(data).hexdigest()[:10]
        (PER_PASSAGE_DIR / f"{name}.woff2").write_bytes(data)
        written.add(f"{name}.woff2")
        return name

    manifest = {}
    for key, filename in (("daily", "dailyPassages.json"), ("festivals", "dailyFestivals.json")):
        manifest[key] = [
            # src 是原文指纹：经句改了而没重跑本脚本，dailyPassageFonts.test.ts 会红
            {
                "src": hashlib.sha256(f"{p['text']}\n{p['text_hans']}".encode()).hexdigest()[:8],
                "hans": emit(prepared, f"“{p['text_hans']}”"),
                "hant": emit(kai_src, f"「{p['text']}」"),
            }
            for p in texts[filename]
        ]
    for stale in PER_PASSAGE_DIR.glob("*.woff2"):
        if stale.name not in written:
            stale.unlink()
    PER_PASSAGE_MANIFEST.write_text(json.dumps(manifest, indent=1) + "\n", encoding="utf-8")
    sizes = sorted(f.stat().st_size for f in PER_PASSAGE_DIR.glob("*.woff2"))
    print(f"daily/: {len(sizes)} 个，中位 {sizes[len(sizes) // 2] / 1024:.1f} KB，最大 {sizes[-1] / 1024:.1f} KB，合计 {sum(sizes) // 1024} KB")


def main() -> None:
    src_dir = pathlib.Path(sys.argv[1])
    sets = json.loads(pathlib.Path(sys.argv[2]).read_text(encoding="utf-8"))
    chars = "".join(sorted(set(sets["simp"]) | set(sets["trad"]) | set(PUNCT)))
    brush = "".join(sorted(c for c in set(sets["simp"]) if c not in PUNCT))
    kai_src = src_dir / "LXGWWenKai-Regular.ttf"
    build(src_dir / "MaShanZheng-Regular.ttf", brush, PUBLIC / f"daily-brush-v{VERSION}.woff2", donor=kai_src)
    build(kai_src, chars, PUBLIC / f"daily-kai-v{VERSION}.woff2")
    MANIFEST.write_text(
        json.dumps({"version": VERSION, "brush": brush, "kai": chars}, ensure_ascii=False, indent=1) + "\n",
        encoding="utf-8",
    )
    build_per_passage(src_dir / "MaShanZheng-Regular.ttf", kai_src)


if __name__ == "__main__":
    main()
