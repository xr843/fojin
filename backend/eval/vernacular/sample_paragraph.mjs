// 逐段白话评测抽样（判据见 GATE_PARAGRAPH.md）：固定种子从 10 部经律论疏各抽 4 段，共 40 段。
//
// 与读者看到的完全一致：分段用阅读页同一个 reflowText（frontend/src/utils/textReflow.ts），
// 切块与每块语境用组件同一个 splitParagraph / chunkRequests（frontend/src/components/reader/paragraphChunks.ts）。
// 原文取自公开 API（不连库、不调模型），必须带 User-Agent: curl/8.5.0，否则 403。
//
// 在仓库根目录运行（Node ≥ 22.6）：
//   node --experimental-strip-types backend/eval/vernacular/sample_paragraph.mjs > backend/eval/vernacular/sample_paragraph.jsonl
// 抽样统计（每部候选段数、因超长被排除的段数）写到 stderr。

import { reflowText } from "../../../frontend/src/utils/textReflow.ts";
import { chunkRequests, splitParagraph } from "../../../frontend/src/components/reader/paragraphChunks.ts";

const API = "https://fojin.app/api";
const UA = "curl/8.5.0";
// 经：金剛 法華 楞嚴 雜阿含；律：四分律；论：俱舍 成唯識 中論；疏：俱舍論記；禅宗：壇經
const TEXTS = ["T0235", "T0262", "T0945", "T0099", "T1428", "T1558", "T1585", "T1564", "T1821", "T2008"];
const PER_TEXT = 4;
const SEED = 20261129;
const MIN_CHARS = 20; // 「如是我聞：」这类引导短句不算一段
const MAX_CHARS = 800; // 超长段排除（裁判读不动），被排除的比例写进 stderr 与 GATE 结果
const CONTEXT = 150;

// mulberry32：可复现的伪随机
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(SEED);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

async function get(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(API + path, { headers: { "User-Agent": UA, Accept: "application/json" } });
    if (r.ok) return r.json();
    if (r.status < 500 && r.status !== 429) throw new Error(`${path} → HTTP ${r.status}`);
    await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
  }
  throw new Error(`${path} 重试 3 次仍失败`);
}

const ids = await get(`/texts/lookup-cbeta?ids=${TEXTS.join(",")}`);
for (const cid of TEXTS) {
  const tid = ids[cid];
  if (!tid) throw new Error(`missing ${cid}`);
  const meta = await get(`/texts/${tid}`);
  const juans = (await get(`/texts/${tid}/juans`)).juans.map((j) => j.juan_num);
  const seen = new Set();
  let picked = 0;
  let tries = 0;
  let candidates = 0;
  let tooLong = 0;
  const cache = new Map();
  while (picked < PER_TEXT && tries < 50) {
    tries++;
    const juan = pick(juans);
    if (!cache.has(juan)) {
      const c = await get(`/texts/${tid}/juans/${juan}`);
      const segs = reflowText(c.content).filter((s) => "text" in s);
      const prose = segs.map((s, i) => ({ s, i })).filter(({ s }) => s.type === "prose" && s.text.trim().length >= MIN_CHARS);
      const ok = prose.filter(({ s }) => s.text.trim().length <= MAX_CHARS);
      candidates += prose.length;
      tooLong += prose.length - ok.length;
      cache.set(juan, { segs, ok });
    }
    const { segs, ok } = cache.get(juan);
    if (ok.length === 0) continue;
    const { s, i } = pick(ok);
    const k = `${juan}:${i}`;
    if (seen.has(k)) continue;
    seen.add(k);
    picked++;
    // 组件的 before/after：相邻正文（含偈颂、品题）拼起来取 150 字——主会话接线时按同样口径传
    const before = segs.slice(0, i).map((x) => x.text).join("").slice(-CONTEXT);
    const after = segs.slice(i + 1).map((x) => x.text).join("").slice(0, CONTEXT);
    const paragraph = s.text.trim();
    const chunks = chunkRequests(splitParagraph(paragraph), before, after);
    process.stdout.write(
      JSON.stringify({
        id: `${cid}-${picked}`,
        cbeta_id: cid,
        text_id: tid,
        title: meta.title_zh,
        translator: meta.translator ?? null,
        dynasty: meta.dynasty ?? null,
        juan,
        segment_index: i,
        paragraph,
        before,
        after,
        chunks,
      }) + "\n",
    );
  }
  if (picked < PER_TEXT) throw new Error(`${cid} 只抽到 ${picked} 段`);
  process.stderr.write(`${cid} ${meta.title_zh}: 抽过的卷里候选段 ${candidates}，其中 >${MAX_CHARS} 字被排除 ${tooLong}\n`);
}
