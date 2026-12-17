// 列出今日经句池（含节日经句）在简体、繁体界面下要显示的全部字，给 build_daily_fonts.py 用。
// 与站内的显示规则一致：简体走 OpenCC，繁体就是原文（src/utils/hanScript.ts 的 toHant）。
// 在 frontend/ 目录下运行（要用它的 node_modules）：node scripts/daily_font_chars.mjs > chars.json
import fs from "fs";
import * as OpenCC from "opencc-js";

// 轮换池 + 佛教节日经句（节日当天同样用这两份字体）
const pool = [
  ...JSON.parse(fs.readFileSync("src/data/dailyPassages.json", "utf8")),
  ...JSON.parse(fs.readFileSync("src/data/dailyFestivals.json", "utf8")),
];
const toSimp = OpenCC.Converter({ from: "tw", to: "cn" });
const simp = new Set();
const trad = new Set();
for (const p of pool) {
  for (const c of toSimp(p.text)) simp.add(c);
  for (const c of p.text) trad.add(c);
}
console.log(JSON.stringify({ simp: [...simp].join(""), trad: [...trad].join("") }));
