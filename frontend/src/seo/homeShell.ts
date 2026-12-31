import type { SeoLang } from "./langUrl";

/**
 * 只属于首页外壳 `dist/_home/index*.html` 的东西（nginx `location = /` 才会用到它们）。
 *
 * 不写进 index.html：那是所有路由共用的总外壳——SW 离线回退、后端给经典页注入 SEO 正文
 * （backend/app/api/seo.py 按 `<div id="root"></div>` 原样匹配）都拿它当底，首页专用的
 * 预加载放进去，等于让每个页面的首次访问都白下一张用不到的图。
 *
 * 纯函数，构建时由 vite.config.ts 的 seoPages() 调用。
 */

export interface HeroAssets {
  /** 带内容哈希的站内路径，如 /assets/landscape-day-Ab12.avif */
  day: string;
  night: string;
}

/** 从 dist/assets 的文件名里找出两张底图；少一张就抛错，让构建当场失败。 */
export function heroAssetsFrom(files: string[]): HeroAssets {
  const find = (name: string): string => {
    const file = files.find((f) => new RegExp(`^${name}-[\\w-]+\\.avif$`).test(f));
    if (!file) throw new Error(`no ${name}-*.avif in dist/assets — does home.css still reference it?`);
    return `/assets/${file}`;
  };
  return { day: find("landscape-day"), night: find("landscape-night") };
}

/**
 * 首页底图预加载：和脚本并行下载，不必等样式表到了才开始。
 *
 * 按系统深浅色各一条，浏览器只下匹配的那张。手动选了与系统相反的主题时会多下一张
 * （约 30 KB），换来绝大多数人（默认跟随系统）不等。type 让不支持 AVIF 的浏览器跳过。
 */
export function withHeroPreload(html: string, { day, night }: HeroAssets): string {
  const tag = (href: string, scheme: "light" | "dark") =>
    `<link rel="preload" as="image" type="image/avif" href="${href}" media="(prefers-color-scheme: ${scheme})" fetchpriority="high" />`;
  const anchor = '<link rel="icon"';
  if (!html.includes(anchor)) throw new Error('index.html has no <link rel="icon"> to anchor the hero preload on');
  return html.replace(anchor, () => `${tag(day, "light")}\n    ${tag(night, "dark")}\n    ${anchor}`);
}

export interface HomeCopy {
  tagline: string;
  /** 搜索框提示语；手机上用短的那句（与 HomePage 的取法一致） */
  placeholder: string;
  placeholderShort: string;
  /** 8 秒还没换成真页面时显示的一句 */
  slow: string;
}

/**
 * 骨架样式。数值照抄 styles/home.css 各断点，homeShell.test.ts 会逐项比对；颜色取自
 * global.css 的浅色 / 深色 token（外壳里还没有样式表，只能写死）。
 *
 * `.fj-boot-rest` 的高度 = 真页面里搜索框下沿到信任说明下沿的距离（游客、没有阅读记录、
 * 今日经句一行放得下时实测），用来把垂直居中的站名和搜索框顶到同一个位置。首页版式改了要
 * 重新量。经句长到折成两行的日子，电脑上换成真页面时搜索框会上移 12–18px。
 *
 * 英文的几条按界面语言（data-ui-lang）而不是外壳语言写：英文浏览器打开 / 拿到的是中文外壳。
 */
function bootCss(lang: SeoLang, copy: HomeCopy, { day, night }: HeroAssets): string {
  const en = (part: string, body: string) => `html[data-ui-lang="en"] .fj-boot-${part}{${body}}`;
  const hero = (scrim: string, url: string, tint: string) =>
    `${scrim},url(${url}) center 70%/cover no-repeat,${tint}`;
  return [
    // 站名字体（3 KB，index.html 已预加载）。与 fonts.css 里那条同源同范围；这里用 block，
    // 宁可空一瞬也不先用宋体写一遍「佛津」
    `@font-face{font-family:"Ma Shan Zheng";src:url(/fonts/MaShanZheng-title-v2.woff2) format("woff2");font-display:block;unicode-range:U+4F5B,U+6D25}`,
    `body{margin:0}`, // 浏览器默认 8px，样式表到了才清，骨架会先偏一下再跳回来
    `html:not([data-theme]) .fj-boot{display:none}`,
    // 写成「有这个属性且不等于」：theme-init.js 在 Cloudflare 缓存 4 小时，部署后会有人拿到
    // 还不写这个属性的旧版，那时宁可照常显示（绝大多数读者语言就是一致的）
    `html[data-ui-lang]:not([data-ui-lang="${lang}"]) .fj-boot-copy{visibility:hidden}`,
    `.fj-boot{min-height:100vh;background:#f8f5ef;color:#2b2318;font-family:serif}`,
    `.fj-boot-head{box-sizing:border-box;display:flex;align-items:center;height:52px;padding:0 32px;border-bottom:1px solid rgba(217,208,193,.5);font:400 22px/33px "Ma Shan Zheng",serif;letter-spacing:4px}`,
    `.fj-boot-hero{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:calc(100vh - 102px);padding: 60px 24px 48px;overflow:hidden;background:${hero(
      "linear-gradient(180deg,transparent 42%,rgba(248,245,239,.17) 72%,rgba(248,245,239,.34) 100%)",
      day,
      "linear-gradient(180deg,#f4e8d6 0%,#ece0cb 40%,#d3dad0 75%,#c6cec5 100%)",
    )}}`,
    `.fj-boot-title{font-family:"Ma Shan Zheng",serif;font-size: 88px;line-height:1.2;letter-spacing: 32px;padding-left:32px;margin-bottom:8px}`,
    `.fj-boot-title b{font-weight:400;color:#8b2500}`,
    `.fj-boot-tagline{font-size:15px;line-height:21px;letter-spacing:5px;padding-left:5px;margin-bottom:28px;text-align:center;color:#5c4f3d}`,
    `.fj-boot-search{box-sizing:border-box;flex:none;display:flex;align-items:center;justify-content:space-between;width:100%;max-width:920px;height: 56px;border:1px solid #d9d0c1;border-radius:8px;overflow:hidden;background:#fff;color:#746958;font-size:15px}`,
    `.fj-boot-search>span{padding-left:22px}.fj-boot-search i{width:103px;height:100%;background:#8b2500}`,
    `.fj-boot-short{display:none}`,
    `.fj-boot-rest{flex:none;height:356px}`,
    // 纯 CSS 延时：骨架看着像正常页面，程序迟迟没加载下来时要告诉读者，不然像是点了没反应。
    // 文字写在 content 里而不是正文里：百度不执行脚本，正文里有这句就会被当成首页摘要
    `.fj-boot-slow{margin:0;padding-top:18px;text-align:center;font-size:14px;line-height:22px;color:#5c4f3d;opacity:0;animation:fj-boot-slow .4s 8s forwards}`,
    `.fj-boot-slow::after{content:${JSON.stringify(copy.slow)}}`,
    `@keyframes fj-boot-slow{to{opacity:1}}`,
    `.fj-boot-tabs{display:none}`,
    en("title", "font-size:72px;letter-spacing:8px;padding-left:8px") +
      en("tagline", "letter-spacing:2px;padding-left:2px") +
      en("rest", "height:410px"),
    // 深色
    `html[data-theme="dark"] .fj-boot{background:#2f2820;color:#efe8db}`,
    `html[data-theme="dark"] .fj-boot-head{background:#4a4133}`,
    `html[data-theme="dark"] .fj-boot-hero{background:${hero(
      "linear-gradient(180deg,rgba(14,13,12,.18) 0%,transparent 30%,transparent 60%,rgba(10,10,9,.35) 100%)",
      night,
      "linear-gradient(180deg,#2c2a28 0%,#3a3834 45%,#2b2f29 75%,#1c211c 100%)",
    )}}`,
    `html[data-theme="dark"] .fj-boot-title b{color:#f2a07a}`,
    `html[data-theme="dark"] .fj-boot-tagline,html[data-theme="dark"] .fj-boot-slow{color:#e9e0cf}`,
    `html[data-theme="dark"] .fj-boot-search{background:#4a4133;border-color:#60553f;color:#c6bca6}`,
    `html[data-theme="dark"] .fj-boot-search i{background:#e5764a}`,
    // 断点与 home.css 同序
    `@media (min-width:769px) and (max-height:820px){.fj-boot-hero{padding: 28px 24px 24px}.fj-boot-title{font-size: 64px;margin-bottom:2px}.fj-boot-tagline{margin-bottom:20px}.fj-boot-rest{height:293px}${en("rest", "height:347px")}}`,
    `@media (min-width:1500px) and (min-height:900px){.fj-boot-hero{padding: 44px 24px 36px}.fj-boot-search{max-width:1080px;height: 60px;font-size:16px}.fj-boot-search>span{padding-left:26px}.fj-boot-search i{width:113px}.fj-boot-tagline{font-size:17px;line-height:25px}.fj-boot-rest{height:393px}${en("rest", "height:433px")}}`,
    `@media (min-width:769px) and (max-width:900px){.fj-boot-rest{height:383px}}`,
    `@media (max-width:768px){.fj-boot-head{padding:0 12px}.fj-boot-hero{padding: 40px 16px 32px}.fj-boot-title{font-size: 48px;letter-spacing: 12px;padding-left:12px}.fj-boot-tagline{font-size:12px;line-height:17px;letter-spacing:4px;padding-left:4px;margin-bottom:20px}.fj-boot-search{height: 48px;font-size:13px}.fj-boot-search>span{padding-left:16px}.fj-boot-search i{width:84px}.fj-boot-long{display:none}.fj-boot-short{display:inline}.fj-boot-rest{height:508px}${en("title", "font-size:40px;letter-spacing:4px;padding-left:4px")}${en("tagline", "letter-spacing:1px;padding-left:1px")}${en("rest", "height:535px")}.fj-boot-tabs{display:block;position:fixed;left:0;right:0;bottom:0;height:56px;background:#f8f5ef;border-top:1px solid #d9d0c1}html[data-theme="dark"] .fj-boot-tabs{background:#2f2820;border-color:#60553f}}`,
    `@media (max-width:480px){.fj-boot-hero{padding: 24px 14px 24px}.fj-boot-title{font-size: 40px;letter-spacing: 8px;padding-left:8px;margin-bottom:4px}.fj-boot-tagline{letter-spacing:3px;padding-left:3px;margin-bottom:16px}.fj-boot-search{height: 44px;border-radius:6px}.fj-boot-search>span{padding-left:14px}.fj-boot-search i{width:42px}.fj-boot-rest{height:562px}${en("rest", "height:617px")}}`,
  ].join("\n");
}

const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * 首页骨架：样式表和脚本还在路上时先画出顶栏、山水、站名和搜索框。
 *
 * 2026-12-17 模拟慢手机网络（1.6 Mbps / 150 ms / CPU×4）：此前 4.5 秒内整屏空白。
 * - 放在 `#root` 里：React 首次渲染会清空容器，骨架自己就没了。
 * - 样式表挪到骨架后面：留在 head 里会挡住绘制。后面紧跟同步的 registerSW.js（一百多字节）：
 *   Safari 不等样式表就运行 module / defer 脚本，样式晚到时整页会没样式；同步脚本在所有
 *   浏览器里都等样式表，又挡着解析，module 排在它后面才轮得到。
 * - 文字只用系统字体，站名用已预加载的 3 KB 子集。
 * - 只是画面，不能点；aria-hidden，读屏软件直接等真页面。
 */
export function withHomeSkeleton(html: string, lang: SeoLang, copy: HomeCopy, assets: HeroAssets): string {
  const root = '<div id="root"></div>';
  if (!html.includes(root)) throw new Error(`home shell: ${root} not found in index.html`);
  const links = html.match(/[ \t]*<link rel="stylesheet"[^>]*>\n?/g) ?? [];
  if (!links.length) throw new Error("home shell: no <link rel=\"stylesheet\"> in index.html — run on the built file");
  const sync = /[ \t]*<script(?![^>]*\b(?:defer|async)\b)[^>]*src="\/registerSW\.js"[^>]*><\/script>/.exec(html)?.[0];
  if (!sync) throw new Error("home shell: no synchronous registerSW.js script in index.html");
  for (const l of [...links, sync]) html = html.replace(l, () => "");

  // 英文界面的站名是「FoJin」，要另一份字体，这一两秒不值得为它多下一次
  const title = lang === "en" ? "&nbsp;" : "<b>佛</b>津"; // i18n-exempt
  const text = `<style>${bootCss(lang, copy, assets)}</style>`;
  const skeleton = [
    `<div class="fj-boot" aria-hidden="true">`,
    `<div class="fj-boot-head">${"佛津"}</div>`, // i18n-exempt
    `<div class="fj-boot-hero">`,
    `<div class="fj-boot-title${lang === "en" ? "" : " fj-boot-copy"}">${title}</div>`,
    `<div class="fj-boot-tagline fj-boot-copy">${escapeText(copy.tagline)}</div>`,
    `<div class="fj-boot-search"><span class="fj-boot-copy"><span class="fj-boot-long">${escapeText(copy.placeholder)}</span><span class="fj-boot-short">${escapeText(copy.placeholderShort)}</span></span><i></i></div>`,
    `<div class="fj-boot-rest"><p class="fj-boot-slow fj-boot-copy"></p></div>`,
    `</div><div class="fj-boot-tabs"></div></div>`,
  ].join("");
  return html
    .replace("</head>", () => `${text}\n  </head>`)
    .replace(root, () => `<div id="root">${skeleton}</div>\n${links.join("")}${sync}`);
}
