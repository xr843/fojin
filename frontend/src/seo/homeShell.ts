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
