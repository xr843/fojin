# 首页视觉与首屏（2026-12-17）

> **给执行者：** 逐任务实施，先写会红的测试再写代码；步骤用 `- [ ]` 勾选。

**目标：** 首页文字看得清（浅色不被飞鸟压字、深色对比度达标）、手机卡片写明内容、首次打开先出画面。

**做法：** 三个 PR 依次合并。① 背景画换成两张构建期带哈希的图（白天 / 月夜），由 CSS 按 `data-theme` 选图；② 功能卡在手机上改成「图标 + 名称 + 一行说明」的列表，卡片内容按界面语言给对应文字；③ 只在首页专用外壳 `_home/index*.html` 里放静态骨架，经句字体按句切成小文件。

**技术：** React 19 + Vite 8 + antd 5；FastAPI；fontTools。

## 已有决定（不要改回去）

- 首屏不放大号「问小津」按钮、副标题保持「全球佛教古籍数字资源聚合平台」。
- 功能卡与顶部导航一一对应、同顺序；卡片内容每次刷新随机换。
- 热门检索留在输入框下拉里；「接着读」是一行文字；小津默认右下角、不持久化位置。
- 首页静态导入链里不许出现 `utils/hanScript`（OpenCC 词库约 550 KB）。

## 现状（生产实测，游客）

| 问题 | 数据 |
|---|---|
| 飞鸟压字 | 360–2560 宽各档都有，手机上穿过「11,648」 |
| 底图发糊 | 线上 WebP 19 KB，天空有色块；仓库 PNG 原图干净 |
| 深色对比度 | 11 类文字 9 类为 1.0–1.9（标准 4.5） |
| 手机卡片 | 说明被隐藏，链接仍带随机 `?q=` |
| 首次打开 | 1.6 Mbps / 150 ms / CPU×4：4.5 秒才有画面，毛笔字 11 秒 |
| 英文首页 | 为「FoJin」五个字母下载 3.2 MB 字体 |

## 约束

- `dist/index.html`（SPA 总外壳）里的 `<div id="root"></div>` 必须原样保留：`backend/app/api/seo.py` 的 `_ROOT_DIV_RE` 靠它注入 SEO 正文。骨架只进 `_home/index*.html`。
- 生产 CSP：`script-src 'self'`（不许内联脚本、不许 `onload=`），`style-src 'unsafe-inline'`（可内联样式），`img-src` 不含 `blob:`。
- 骨架里的文字不许用 `Noto Serif SC`：一用到就提前触发约 1 MB 字体下载，和程序抢带宽（原型实测可操作时间 4.5 → 8 秒）。
- 前端门禁：`npm run lint -- --max-warnings 0`、`npm run i18n:check`、`npx tsc -b --noEmit`、`npm test`、`npm run build`。

---

## PR 1：背景画与深色月夜

**文件**
- 新增 `frontend/src/assets/landscape-day.webp`、`frontend/src/assets/landscape-night.webp`、`frontend/scripts/build_landscape.py`
- 改 `frontend/src/pages/HomePage.tsx`、`frontend/src/styles/home.css`、`frontend/src/pages/NotFoundPage.tsx`、`frontend/src/styles/notfound.css`、`frontend/index.html`、`frontend/src/seo/buildShells.ts`、`frontend/vite.config.ts`
- 测试 `frontend/src/styles/homeHero.test.ts`、`frontend/src/seo/buildShells.test.ts`

- [ ] 测试：`.home-hero-bg` 与深色规则各引用一张 assets 图；站名左内边距等于字距（四档字号都查）；`_home` 外壳含按系统深浅色区分的两条预加载，其余外壳与总外壳不含。
- [ ] `build_landscape.py`：从 `public/landscape-bg.png` 修掉文字区 17 只小鸟、导出白天版；同一张图按亮度曲线压暗、日轮改月轮，导出月夜版。
- [ ] CSS 改用 `background-image`；深色去掉压暗蒙版与文字描边。
- [ ] 量对比度：浅色不低于现状，深色每一类中位 ≥ 4.5。

## PR 2：功能卡、搜索栏、小问题

**文件**
- 新增 `frontend/src/components/HomeFeatureIcons.tsx`、`frontend/src/utils/phraseBreaks.ts`
- 改 `HomePage.tsx`、`home.css`、`homeShowcase.ts`、`api/client.ts`、三份 `translation.json`、`backend/app/services/home_showcase.py`
- 删 `frontend/src/components/SourceSelector.tsx` 及其样式、文案键
- 测试 `HomePage.cards.test.tsx`、`homeShowcase.test.ts`、`phraseBreaks.test.ts`、`backend/tests/test_home_showcase.py`

- [ ] 手机（≤768px）五张卡改列表，说明单行省略，链接带的内容与显示的一致。
- [ ] 繁体界面用 `questions_hant` / `names_i18n.hant`；英文界面用英文静态文案与不带 `?q=` 的链接、`names_i18n.en`。
- [ ] 去掉搜索栏左侧数据源筛选（`/search?sources=` 仍支持）。
- [ ] 游客提示缩短，手机上给小津让出位置；关闭钮不被挡。
- [ ] 长卷说明两行放得下；说明只在词与词之间换行。

## PR 3：首次打开

**文件**
- 新增 `frontend/src/seo/homeSkeleton.ts`、`frontend/public/fonts/daily/*.woff2`、`frontend/public/fonts/MaShanZheng-latin-v1.woff2`、`frontend/src/data/dailyPassageFonts.json`
- 改 `buildShells.ts`、`vite.config.ts`（`injectRegister: "script-defer"`）、`public/theme-init.js`、`HomeDaily.tsx`、`dailyPassage.ts`、`fonts.css`、`backend/scripts/build_daily_fonts.py`
- 测试 `homeSkeleton.test.ts`、`buildShells.test.ts`、`dailyPassage.test.ts`、`HomeDaily.test.tsx`

- [ ] 骨架：顶栏、底图、站名、副标题、搜索框；界面语言与外壳不一致时不显示文字。
- [ ] 经句字体：每句一个小文件，文件名带内容哈希；首页不再引用两份大字体。
- [ ] 英文站名用 13 KB 拉丁子集。
- [ ] 同一限速条件下对比：首次见到画面 < 1 秒，可操作时间不变慢超过 0.3 秒。

## 上线验收

1. CI 全绿；每个 PR 由没看过实施过程的评审者过一遍（`REVIEW.md` + diff）。
2. 部署日志出现 `Done. Deployed <7 位 sha>`。
3. 生产上：真 Chrome 登录态、Playwright 游客（1920 / 1366 / 820 / 390，深浅两套，简 / 繁 / 英），真手机各看一遍。
4. 到期复查：卡片点击率对照基线（手机 46.7%、电脑 44.7%）。
