import type { StyleSpecification } from "maplibre-gl";

/**
 * 佛教史地图跨页面留着的东西。单独一个小文件：长卷页要在渲染时知道地图建没建好，
 * 又不能为此把地图库提前打进来（这里只引类型）。
 */

/** 改好的底图样式，键是「深浅色|繁简」。同一个对象交给收着的地图，它就不用重载底图 */
export const styleCache: Record<string, StyleSpecification> = {};

/** 建好后会收着复用的地图（react-map-gl 的 reuseMaps）的画布，通常只有一张 */
const canvases = new Set<HTMLCanvasElement>();

export const rememberMapCanvas = (c: HTMLCanvasElement) => {
  canvases.add(c);
};

/**
 * 收着的地图是不是坏了：系统可能在它收着的时候收回显卡资源（开了太多带地图的页面、显卡驱动重启），
 * 不一定归还。坏了还拿来用，地图会一直空白，只有刷新网页才好。
 */
export const isSavedMapLost = () =>
  [...canvases].some((c) => (c.getContext("webgl2") ?? c.getContext("webgl"))?.isContextLost() ?? true);

/** 有没有建好的地图可以直接拿回来用 */
export const isHistoryMapWarm = () => canvases.size > 0 && !isSavedMapLost();

/** 仅供测试：回到刚打开网站的样子 */
export const resetHistoryMapWarm = () => {
  canvases.clear();
  for (const k of Object.keys(styleCache)) delete styleCache[k];
};
