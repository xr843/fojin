# 佛教史「全屏地图」模式 + 地图可读性（2026-12-01）

用户：认可地图优化建议，并要「像江山时序那样的全屏模式」（地图铺满、底部时间轴、浮动卡片）。

## 现状（实测）
- /history：左 2/3 长卷（甘特式时间轴），右 1/3 地图（1600 宽时 542×586）。地图是 `frontend/src/components/history/HistoryMap.tsx`（MapLibre + MapTiler landscape / streets-v2-dark），点数据 `public/history-people.json`（372 人，343 有籍贯 `o=[lon,lat,古地名,'high'|'low']`，24 个 low；葬地 `bu`），行迹 `public/history-journeys.json`。
- 45/343（13%）籍贯在中国本部视野外（天竺、西域、龟兹、安息、师子国…）——默认视野看不见。
- 圆点不带名字、同地多人叠在一起、low 与 high 画法一样、没有图例。

## A. 全屏模式（分支 feat/history-fullscreen，负责 HistoryPage 与新组件，**不改 HistoryMap.tsx 内部**）
- 入口：地图面板右上「全屏」按钮 + `F` 键；`Esc` / 「退出全屏」返回；URL `?view=map`（可分享、刷新保持）。
- 布局：地图铺满视口（隐藏站点顶栏 / 页脚 / 底部 Tab）；
  - 底部时间轴条：朝代色带（复用长卷的朝代数据与配色）、可拖动年份游标、播放/暂停、倍速 1×/2×/4×、←→ 逐年、Shift+←→ ±10 年、空格播放、年份输入框；与现有「播放年代」同一套状态。
  - 左上：搜索人物（复用现有找人逻辑），选中后地图飞到并打开人物卡。
  - 左下卡片：当前年份 · 朝代 · 在世 N 人（可滚动名单，点名字=选人）+ 图例位（图例组件由 B 提供，A 先留插槽）。
  - 右侧：人物卡（复用现有人物卡 / 本传行迹），可关闭。
  - 手机（≤768）：卡片与人物卡改底部抽屉；时间轴条简化（色带+游标+播放）。
- 非全屏布局完全不变（测试证明）。

## B. 地图可读性（分支 feat/history-map-readable，负责 HistoryMap.tsx 与新数据文件，**不改 HistoryPage.tsx**）
- 新增可选 props（默认值保持现状）：`extent?: "china" | "silkroad"`（silkroad 视野含天竺、西域，约东经 60–135、北纬 5–50）、`showLegend?: boolean`。
- 地图内「东传之路 / 中国本部」切换按钮（非全屏也可用）。
- 悬停（触屏为点按）提示：古地名 + 这里的高僧（最多 5 个名字 + 「等 N 人」）；DILA 地名库若有今地名就显示「（今 X）」，没有就不显示——**不编**。
- 同一地点（约 30 公里内或同名）多人聚合成一个点、点大小随人数、标人数；low 可信度画空心点。
- 图例组件 `HistoryMapLegend`（籍贯 / 葬地 / 行迹站 / 空心=坐标不确定），导出给 A 的左下卡片用；showLegend 时地图内自带一份。
- 佛教重镇古名层：长安、洛阳、建康、庐山、五台山、天台山、嵩山、峨眉山、九华山、普陀山等，坐标取 DILA 地名库（写明来源），小号仿宋、与现代省会层区分（省会层 `provincialCapitals.ts` 已有）。
- 地形晕渲适度调淡（hillshade 不透明度），数据点更醒目；深浅两套底图都要验。

## 共同
- 中文文案走 i18n（zh / zh-Hant / en）；地名数据行 `// i18n-exempt`。
- 公开仓：测试 / 注释 / 提交说明不得出现真实读者信息。
- 门禁看**退出码**，不要 `| tail -1` 截断（i18n:check 失败曾被截掉）。
- MapTiler key 只认 fojin.app：本地 Playwright 用 `ctx.route('https://api.maptiler.com/**')` 改 Origin/Referer 头。
