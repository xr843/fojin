// 打包后给 dist 里的文字类文件备好压缩版，nginx.conf 直接发，不用临时压：
// - .js .css .html .svg .json 各一份 gzip 最高级的 .gz（gzip_static）
// - /assets/ 里的 .js .css 再各一份 Brotli 最高级的 .br，收 br 的优先发它
// 用法：node scripts/precompress.mjs dist（Dockerfile 打包时跑，CI 检查 nginx 配置前也跑）
//
// 不靠 Cloudflare 临时压：它只用第 4 级，和 gzip -9 差不多。2026-12-17 全站 201 个文件实测：
// gzip -1 2,990 KB、gzip -9 2,661、Brotli 4 级 2,625、Brotli 11 级 2,099。
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const brotli = promisify(zlib.brotliCompress);
const dist = process.argv[2] ?? "dist";
const dir = path.join(dist, "assets");

const texts = (await fs.readdir(dist, { recursive: true, withFileTypes: true })).filter(
  (e) => e.isFile() && /\.(js|css|html|svg|json)$/.test(e.name),
);
for (const e of texts) {
  const file = path.join(e.parentPath, e.name);
  await fs.writeFile(`${file}.gz`, zlib.gzipSync(await fs.readFile(file), { level: 9 }));
}
console.log(`precompress: ${texts.length} files (gzip)`);

const files = (await fs.readdir(dir)).filter((f) => /\.(js|css)$/.test(f));
if (!files.length) throw new Error(`precompress: no .js/.css in ${dir}`);

const sizes = await Promise.all(
  files.map(async (f) => {
    const source = await fs.readFile(path.join(dir, f));
    const packed = await brotli(source, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: source.length,
      },
    });
    await fs.writeFile(path.join(dir, `${f}.br`), packed);
    return [source.length, packed.length];
  }),
);
const kb = (i) => Math.round(sizes.reduce((n, s) => n + s[i], 0) / 1024);
console.log(`precompress: ${files.length} files, ${kb(0)} KB -> ${kb(1)} KB (brotli)`);
