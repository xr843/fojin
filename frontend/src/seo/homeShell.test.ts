import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { homeCopy } from "./buildShells";
import { heroAssetsFrom, withHeroPreload, withHomeSkeleton } from "./homeShell";

const template = readFileSync(resolve(__dirname, "../../index.html"), "utf-8");
const FILES = ["index-a1.js", "landscape-day-Ab_1.avif", "landscape-day-zz.webp", "landscape-night-C-2.avif", "landscape-night-y.webp"];

describe("heroAssetsFrom", () => {
  it("从 dist/assets 的文件名里认出带哈希的两张 AVIF", () => {
    expect(heroAssetsFrom(FILES)).toEqual({ day: "/assets/landscape-day-Ab_1.avif", night: "/assets/landscape-night-C-2.avif" });
  });

  it("缺了任何一张就让构建失败，不许悄悄发一个没有预加载的首页", () => {
    expect(() => heroAssetsFrom(FILES.filter((f) => !f.includes("night")))).toThrow(/landscape-night/);
  });
});

describe("withHeroPreload", () => {
  const html = withHeroPreload(template, heroAssetsFrom(FILES));

  it("两张图各一条预加载，按系统深浅色只下一张", () => {
    const links = html.match(/<link rel="preload" as="image"[^>]*>/g) ?? [];
    expect(links).toHaveLength(2);
    expect(links[0]).toContain('href="/assets/landscape-day-Ab_1.avif"');
    expect(links[0]).toContain('media="(prefers-color-scheme: light)"');
    expect(links[1]).toContain('href="/assets/landscape-night-C-2.avif"');
    expect(links[1]).toContain('media="(prefers-color-scheme: dark)"');
    for (const l of links) expect(l).toContain('type="image/avif"');
  });

  it("排在主题脚本之后：data-theme 仍要最先定下来", () => {
    expect(html.indexOf("/theme-init.js")).toBeLessThan(html.indexOf('as="image"'));
  });

  it("总外壳自己不带底图预加载——其他页面用不着，白下一张", () => {
    expect(template).not.toMatch(/rel="preload"[^>]*as="image"/);
    expect(template).not.toContain("landscape-bg.webp\" as=");
  });

  it("不动 root 容器：后端按原样匹配它来注入 SEO 正文", () => {
    expect(html).toContain('<div id="root"></div>');
  });
});

describe("withHomeSkeleton", () => {
  const CSS_LINK = '<link rel="stylesheet" crossorigin href="/assets/index-x1.css">';
  const SW_SCRIPT = '<script id="vite-plugin-pwa:register-sw" src="/registerSW.js"></script>';
  const built = template.replace("</head>", `  ${CSS_LINK}\n  ${SW_SCRIPT}</head>`);
  const hero = heroAssetsFrom(FILES);
  const zh = withHomeSkeleton(built, "zh", homeCopy("zh"), hero);
  const en = withHomeSkeleton(built, "en", homeCopy("en"), hero);
  const homeCss = readFileSync(resolve(__dirname, "../styles/home.css"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
  const bootCss = /<style>([\s\S]*?)<\/style>/.exec(zh)![1];

  it("放在 root 里面：React 第一次渲染时自己会清掉，不用另写移除逻辑", () => {
    expect(zh).toMatch(/<div id="root"><div class="fj-boot" aria-hidden="true">/);
  });

  it("样式表挪到骨架后面：留在 head 里就要等它下完才画得出第一屏", () => {
    expect(zh.split(CSS_LINK)).toHaveLength(2);
    expect(zh.indexOf(CSS_LINK)).toBeGreaterThan(zh.indexOf("fj-boot-hero"));
    expect(zh.indexOf(CSS_LINK)).toBeLessThan(zh.indexOf('type="module"') === -1 ? Infinity : zh.indexOf("</body>"));
  });

  it("样式表后面紧跟一个同步脚本：Safari 不等样式表就运行 module / defer 脚本，样式晚到时整页会没样式，只有同步脚本挡得住", () => {
    expect(zh.split(SW_SCRIPT)).toHaveLength(2);
    expect(zh.slice(zh.indexOf(CSS_LINK) + CSS_LINK.length).trimStart().startsWith(SW_SCRIPT)).toBe(true);
    // 改成 defer / async 就挡不住了；vite.config.ts 里也不许改回 script-defer
    for (const attr of ["defer", "async"]) {
      const loose = built.replace(SW_SCRIPT, SW_SCRIPT.replace("></script>", ` ${attr}></script>`));
      expect(() => withHomeSkeleton(loose, "zh", homeCopy("zh"), hero)).toThrow(/registerSW/);
    }
    expect(() => withHomeSkeleton(built.replace(SW_SCRIPT, ""), "zh", homeCopy("zh"), hero)).toThrow(/registerSW/);
  });

  it("不用网页宋体：一用到就提前触发约 1 MB 字体下载，和程序抢带宽（实测可操作时间 4.5 → 8 秒）", () => {
    expect(bootCss).not.toContain("Noto Serif");
    expect(zh.slice(zh.indexOf("fj-boot"), zh.indexOf(CSS_LINK))).not.toContain("Noto Serif");
  });

  it("自己声明站名的毛笔字体，用 index.html 已预加载的那个文件：等样式表来声明，站名会先用宋体写一遍", () => {
    const preloaded = /<link rel="preload" href="(\/fonts\/[^"]+)" as="font"/.exec(template)![1];
    expect(bootCss).toContain(`@font-face{font-family:"Ma Shan Zheng";src:url(${preloaded}) format("woff2");font-display:block;unicode-range:U+4F5B,U+6D25}`);
  });

  it("自己清掉 body 默认的 8px 边距：样式表还没到，不清就会先偏 8px 再跳回来", () => {
    expect(bootCss).toContain("body{margin:0}");
  });

  it("合生产 CSP：没有内联脚本和 on* 属性", () => {
    const added = zh.slice(zh.indexOf('<div id="root">'), zh.indexOf(CSS_LINK));
    expect(added).not.toMatch(/<script|\son[a-z]+=/i);
  });

  it("脚本不可用时不显示：主题脚本没跑，说明 React 也不会来替换它", () => {
    expect(bootCss).toContain("html:not([data-theme]) .fj-boot{display:none}");
  });

  it("文字取自对应语言的文案；英文外壳不写「佛津」（英文界面的站名是 FoJin）", () => {
    expect(zh).toContain(homeCopy("zh").tagline);
    expect(en).toContain(homeCopy("en").tagline);
    expect(/<div class="fj-boot-title[^>]*>([\s\S]*?)<\/div>/.exec(en)![1]).not.toContain("佛");
  });

  it("只在明确知道界面语言与外壳不一致时藏文字：theme-init.js 在 Cloudflare 缓存 4 小时，部署后会有人拿到还不写 data-ui-lang 的旧版", () => {
    expect(bootCss).toContain('html[data-ui-lang]:not([data-ui-lang="zh"]) .fj-boot-copy{visibility:hidden}');
    expect(en).toContain('html[data-ui-lang]:not([data-ui-lang="en"]) .fj-boot-copy{visibility:hidden}');
  });

  it("8 秒还没换成真页面就说明情况：骨架看着像正常页面，程序没加载下来时读者会以为点了没反应", () => {
    expect(homeCopy("zh").slow).toMatch(/刷新/);
    expect(bootCss).toContain(`.fj-boot-slow::after{content:${JSON.stringify(homeCopy("zh").slow)}}`);
    expect(bootCss).toMatch(/\.fj-boot-slow\{[^}]*opacity:0[^}]*animation:fj-boot-slow \.4s 8s forwards/);
    expect(bootCss).toContain("@keyframes fj-boot-slow{to{opacity:1}}");
  });

  it("慢网提示只写在样式里，正文里没有：百度不执行脚本，会把它当成首页摘要", () => {
    for (const [html, lang] of [[zh, "zh"], [en, "en"]] as const) {
      expect(html.slice(html.indexOf("<body"))).not.toContain(homeCopy(lang).slow);
    }
  });

  it("没有 root 或样式表时让构建失败", () => {
    expect(() => withHomeSkeleton(template, "zh", homeCopy("zh"), hero)).toThrow(/stylesheet/);
    expect(() => withHomeSkeleton(built.replace('<div id="root"></div>', ""), "zh", homeCopy("zh"), hero)).toThrow(/root/);
  });

  const block = (css: string, media: string) => {
    const i = css.indexOf(media);
    expect(i, media).toBeGreaterThanOrEqual(0);
    let depth = 0;
    let j = css.indexOf("{", i);
    const start = j;
    do {
      if (css[j] === "{") depth++;
      if (css[j] === "}") depth--;
      j++;
    } while (depth > 0);
    return css.slice(start + 1, j - 1);
  };

  it("英文界面的站名、副标题和 home.css 的 :lang(en) 一致；按界面语言写，英文浏览器打开 / 拿到的是中文外壳", () => {
    const phone = "@media (max-width: 768px)";
    for (const [name, real, boot] of [
      ["base", homeCss, bootCss],
      ["手机", block(homeCss, phone), block(bootCss, phone.replace(": ", ":"))],
    ]) {
      const title = /:lang\(en\) \.home-title\s*\{\s*--track:\s*(\d+px);\s*font-size:\s*(\d+px)/.exec(real)!;
      const track = /:lang\(en\) \.home-subtitle,[^{]*\{\s*--track:\s*(\d+px)/.exec(real)![1];
      expect(boot, `${name} 站名`).toContain(
        `html[data-ui-lang="en"] .fj-boot-title{font-size:${title[2]};letter-spacing:${title[1]};padding-left:${title[1]}}`,
      );
      expect(boot, `${name} 副标题`).toContain(
        `html[data-ui-lang="en"] .fj-boot-tagline{letter-spacing:${track};padding-left:${track}}`,
      );
    }
  });

  it("站名字号、字距与搜索框高度和 home.css 一致：改了那边没改这边，换上来时会跳", () => {
    const prop = (css: string, selector: string, name: string) =>
      new RegExp(`(?:^|[}\\s])${selector.replace(".", "\\.")}\\s*\\{[^}]*?(?<=[;{\\s])${name}:\\s*([^;}]+)`).exec(css)?.[1].trim();
    const tiers: [string, string, string][] = [
      ["base", homeCss, bootCss],
      ...[
        "@media (min-width: 769px) and (max-height: 820px)",
        "@media (min-width: 1500px) and (min-height: 900px)",
        "@media (max-width: 768px)",
        "@media (max-width: 480px)",
      ].map(
        (m) => [m, block(homeCss, m), block(bootCss, m.replace(/: /g, ":"))] as [string, string, string],
      ),
    ];
    for (const [name, real, boot] of tiers) {
      expect(prop(boot, ".fj-boot-title", "font-size"), `${name} 站名字号`).toBe(prop(real, ".home-title", "font-size"));
      expect(prop(boot, ".fj-boot-hero", "padding"), `${name} 内边距`).toBe(prop(real, ".home-hero", "padding"));
      const track = prop(real, ".home-title", "--track");
      if (track) expect(prop(boot, ".fj-boot-title", "letter-spacing"), `${name} 字距`).toBe(track);
      const height = prop(real, ".search-combo-bar", "height");
      if (height) expect(prop(boot, ".fj-boot-search", "height"), `${name} 搜索框高`).toBe(height);
    }
  });
});
