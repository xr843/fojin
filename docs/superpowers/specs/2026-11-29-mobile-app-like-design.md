# fojin 手机网页「像 App」——三期设计

2026-11-29 · 用户已批准三期并行实施

## 背景（实测）

- 用户手机（Samsung，1080×2340，Chrome）上 fojin 已作为 WebAPK 安装（`SameTaskWebApkActivity`），
  `manifest.json` 是 `display: standalone`，SW 预缓存已有。缺的不是「装成 App」，是手机上的组织方式。
- 对照识典古籍 App 4.7.0（同一台手机实测）：
  - 阅读页：顶部一行（返回 / 加入书架 / 简繁 / 注 / 译 / 搜索 / ⋯），正文几乎从顶部开始；
    每句原文下灰底白话；右下悬浮「听 / 图 / AI」；底部工具栏「目录 / 笔记 / 进度 / 日间 / 设置」；
    轻点正文 → 沉浸模式（上下栏全隐，底部只剩电量时间与「原图 2/9」）。
  - 划词条：标记 / 写想法 / 词典 / 复制 / 问AI / 听…（fojin 已有同类）。
  - 全局底部 Tab：首页 / 书架 / 分类 / 我的。首页顶部「连续学习」+ 最近读的书。
- fojin 阅读页（390 宽真机）：全站顶栏 + 面包屑 + 经名 + 出处 + 卷选择/更多 ≈ 占首屏 1/3；
  「更多」菜单藏着 9 项（收藏/标注/目次/引用/行首/导出/校勘/跨藏对照/高丽藏）+ 字号；
  只有一个悬浮「小津」按钮；没有底部工具栏，没有沉浸模式，没有逐段白话。

## 共同约束

- **只在手机宽度生效**：用现有 `useNarrowViewport` / `PHONE_VIEWPORT_QUERY`（`frontend/src/hooks/useNarrowViewport`）。
  电脑版（>768px）渲染结果不变——每期都要有测试证明桌面分支没动。
- 不删任何现有功能，只换位置。
- i18n：新文案全部走翻译键（zh / zh-Hant / en 三份），CI 有 i18n ratchet。插值用 `{{n}}`。
- 跨页面复用的组件，样式放在组件自己 import 的 css 里（#1267 教训）。
- 门禁：`npm run lint`（0 warning）、`npx tsc -b --noEmit`、`npm test`、`npm run i18n:check`、`npm run build`；
  后端 `ruff==0.9.7 check app/ eval/` + `pytest tests/ -q`。
- 新增测试必须实测过「去掉实现会红」。

## 第一期：手机阅读外壳（分支 feat/mobile-reader-shell）

范围：`TextReaderPage` 的手机分支。

1. **精简顶栏**：手机上阅读页只留一行「‹ 返回 · 经名（单行省略）· 第 N 卷 ▾」，
   面包屑、出处行、全站顶栏在阅读页手机分支隐藏（出处行挪进「更多」或经名点开的信息面板，不能丢——CBETA 署名是许可义务）。
2. **沉浸模式**：轻点正文空白/普通文字 → 切换上下栏显示；滚动向下时自动收起、向上时出现。
   点到链接、行号、引文、注释标记、已有划选时**不切换**，照原逻辑处理。长按划词不受影响。
3. **底部工具栏**（固定底部，含 iOS safe-area）五格：
   **目录 · 白话 · 问小津 · 字号与日夜 · 更多**
   - 目录 = 现有目次；问小津 = 现有 AI 面板入口（原悬浮按钮在手机上并入工具栏）；
   - 字号与日夜 = 一个面板：字号 A-/A+、主题（浅/深/跟随系统，复用现有主题切换）；
   - 更多 = 现有「更多」菜单全部项（以底部抽屉呈现）+ 出处信息。
   - 白话 = 切换 `useReaderVernacularMode()`（见接口约定），本期只放开关和状态，第二期接内容。
4. 底部工具栏显示时，正文底部留出等高空白，不遮最后一段。

## 第二期：逐段白话对照（分支 feat/paragraph-vernacular）

1. **前端组件** `frontend/src/components/reader/ParagraphVernacular.tsx`：
   props `{ textId: number; paragraph: string; before?: string; after?: string }`。
   - 进入视口（IntersectionObserver，提前 1 屏）才请求；全局并发 ≤2；
   - 段落 >200 字按句末标点切成 ≤200 字小块逐块请求，结果按序拼接；
   - 灰底块显示在段落下方，首块固定标「AI 白话 · 仅供参考，以原文为准」（同一卷只在第一个块完整显示，其余显示小标签即可）；
   - `uncertain` 时提示对照原文与注疏；失败显示一行「白话暂不可用 · 重试」，不抛错不挡正文；
   - 额度用尽：停止继续请求，显示一次「今日白话额度已用完」+ 登录提示（游客）。
2. **后端**：`POST /api/reader/vernacular` 加可选字段 `mode: "selection" | "paragraph"`（默认 selection，向后兼容）。
   paragraph 模式用单独的每日额度（游客 150 段 / 登录 600 段，常量放 `app/services/vernacular.py`），
   缓存键与 selection 共用同一套（同一句同语境可复用）。限流 STRICT_PATHS 规则要确认不会把逐段阅读限死
   （20/min 对逐段太紧：paragraph 模式改为另一档，例如 60/min，需在 rate_limit 里区分）。
3. **评测门槛**（上线前，沿用 `backend/eval/vernacular/GATE.md` 的方法）：从 10 部经律论疏随机抽 40 **段**
   （不是句），用线上同一模型生成，4 个独立盲评裁判；判据：严重错误 ≤1/40、p95 延迟 ≤3 s/块。
   判据先写进 `backend/eval/vernacular/GATE_PARAGRAPH.md` 再跑。实施代理负责抽样脚本与判据；
   实际调用模型的那一步在生产容器里跑，由主会话执行。
4. 埋点：`reader_vernacular` 加 `mode` 字段。

## 第三期：像 App 的整体外壳（分支 feat/mobile-app-shell）

1. **全局底部 Tab**（手机宽度）：首页 · 读经 · 问答 · 我的（我的 = 登录后个人中心 / 未登录去登录）。
   在阅读页（`/texts/:id/read`）与问答页（`/chat`）**不显示**——它们有自己的底部栏。
   当前路由高亮；含 safe-area；页面底部留出等高空白。顶栏手机端相应精简（汉堡菜单保留以容纳其余板块）。
2. **继续阅读**：手机首页把现有「最近阅读」（`HomeRecentReading`）提到首屏最上方。
3. **安装引导**：
   - 安卓 Chrome：捕获 `beforeinstallprompt`，在第二次访问后显示一条可关闭的小横条「添加到桌面，像 App 一样打开」；
   - iOS Safari：显示一步说明（分享 → 添加到主屏幕），可关闭，关闭后 30 天不再出现；
   - 已安装（`display-mode: standalone` 或 `navigator.standalone`）时不显示。
4. **埋点**：每次会话上报一次 `display_mode`（standalone / browser）到 Umami 事件；安装横条显示/点击/关闭事件。

## 接口约定（并行开发的边界）

- `frontend/src/hooks/useReaderVernacularMode.ts`（**第一期创建**）：
  `export function useReaderVernacularMode(): [boolean, (on: boolean) => void]`，持久化 localStorage 键 `fojin.reader.vernacular`。
- `ParagraphVernacular` 组件（**第二期创建**），第二期**不改** `TextReaderPage.tsx`。
  接线（在段落渲染处 `vernacularMode && narrow` 时于段后插入组件）由主会话在第一、二期都合并后完成。
- 第三期**不改** `TextReaderPage.tsx`；第一期**不改** `Layout.tsx` 的全局结构，只能通过路由判断让阅读页隐藏全站顶栏——
  若必须动 `Layout.tsx`，只加一个「当前页是否沉浸阅读页」的判断，并在报告中写明，由主会话合并冲突。

## 验收

每期合并部署后，在用户手机（adb 已连）上实测截图：390 宽阅读页首屏正文起点、沉浸切换、工具栏每格、
白话逐段出现与额度用尽、Tab 高亮与在阅读页/问答页隐藏、安装横条在 standalone 下不出现。
