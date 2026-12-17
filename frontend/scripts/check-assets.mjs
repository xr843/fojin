// 逐个核对 <站点>/assets/ 下的脚本和样式：编码、类型、解压后与 dist 里的原文件一致。
// 用法：node scripts/check-assets.mjs <站点> <dist> [查询串]   由 nginx-assets-check.sh 调用。
// 也可以对着生产跑：dist 用容器里的那份，查询串写 "?v=任意" 绕过 Cloudflare 已缓存的旧版。
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import zlib from "node:zlib";

const [, , base, dist, query = ""] = process.argv;
const local = !base.startsWith("https");
const dir = path.join(dist, "assets");
const TYPES = { ".js": "application/javascript", ".css": "text/css" };
const DECODE = { br: zlib.brotliDecompressSync, gzip: zlib.gunzipSync, none: (b) => b };
const PREPARED = { br: ".br", gzip: ".gz" };
/** 请求方声明能收什么 → 应该发什么。第一种就是 Cloudflare 回源时写的。不到 1 KB 的允许不压 gzip。 */
const CASES = [["br, gzip", "br"], ["gzip, deflate, br, zstd", "br"], ["gzip", "gzip"], ["", "none"]];
/** 少见写法，各试一次即可 */
const ODD_CASES = [["BR", "br"], ["gzip,br;q=0.8", "br"], ["gzip, br;q=0", "gzip"], ["br;q=0.0", "none"], ["x-br, br-x", "none"], ["*", "none"]];

const problems = [];
const check = (ok, message) => ok || problems.push(message);

function get(pathname, acceptEncoding) {
  const headers = { "user-agent": "Mozilla/5.0 check-assets", ...(acceptEncoding && { "accept-encoding": acceptEncoding }) };
  return new Promise((resolve, reject) => {
    (local ? http : https)
      .get(base + pathname, { headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on("error", reject);
  });
}

async function checkFile(file, cases) {
  const original = fs.readFileSync(path.join(dir, file));
  for (const [accept, expected] of cases) {
    const at = `${file} [${accept || "不收压缩"}]`;
    const { status, headers, body } = await get(`/assets/${file}${query}`, accept);
    const encoding = headers["content-encoding"] ?? "none";
    check(status === 200, `${at} 状态 ${status}`);
    const tiny = expected === "gzip" && encoding === "none" && original.length < 1000;
    check(encoding === expected || tiny, `${at} 编码 ${encoding}，应为 ${expected}`);
    check(headers["content-type"] === TYPES[path.extname(file)], `${at} 类型 ${headers["content-type"]}`);
    check(/immutable/.test(headers["cache-control"] ?? ""), `${at} 缺长期缓存头`);
    // 线上宿主机和容器各加一次，合并成「nosniff, nosniff」
    check(/^nosniff(, nosniff)*$/.test(headers["x-content-type-options"] ?? ""), `${at} 缺安全头`);
    if (encoding !== "none") check(/accept-encoding/i.test(headers.vary ?? ""), `${at} 缺 Vary`);
    let decoded;
    try {
      decoded = DECODE[encoding]?.(body);
    } catch {
      /* 下面按内容不符报 */
    }
    check(decoded?.equals(original), `${at} 内容与原文件不符`);
    // 发的必须就是打包时备好的那份：宿主机自己重压一遍，内容也对，但大得多
    const prepared = path.join(dir, file + (PREPARED[encoding] ?? ""));
    if (local && encoding !== "none" && fs.existsSync(prepared)) {
      check(body.equals(fs.readFileSync(prepared)), `${at} 发的不是备好的 ${PREPARED[encoding]}，而是临时压的（${body.length} 字节）`);
    }
  }
}

const files = fs.readdirSync(dir).filter((f) => TYPES[path.extname(f)]);
check(files.length > 0, `${dir} 里没有脚本和样式`);
for (const f of files) await checkFile(f, CASES);

if (local) {
  await checkFile(files[0], ODD_CASES);
  // .br 只许由改写进来，不许直接访问；不存在的文件照旧 404，不能带上编码头
  for (const p of [`/assets/${files[0]}.br`, "/assets/nope-000.js", "/assets/nope-000.css"]) {
    const r = await get(p, "br, gzip");
    check(r.status === 404 && !/br/.test(r.headers["content-encoding"] ?? ""), `${p} 应为不带 br 的 404，实为 ${r.status}`);
  }
  // 没备 .br 的文件（别人自己构建、没跑 precompress）退回 gzip，不许 404
  const bare = "zz-check-without-br.js";
  fs.writeFileSync(path.join(dir, bare), `/* ${"x".repeat(2000)} */`);
  try {
    await checkFile(bare, [["br, gzip", "gzip"]]);
  } finally {
    fs.unlinkSync(path.join(dir, bare));
  }
}

if (problems.length) {
  console.log(problems.slice(0, 20).map((p) => `FAIL ${p}`).join("\n"));
  console.log(`共 ${problems.length} 处不对`);
  process.exit(1);
}
console.log(`ok   ${files.length} 个脚本和样式 × ${CASES.length} 种请求，编码、类型、内容都对`);
