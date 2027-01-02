import type { StyleSpecification } from "maplibre-gl";

/**
 * 佛教史地图跨页面留着的东西。单独一个小文件：长卷页要在渲染时知道地图建没建好，
 * 又不能为此把地图库提前打进来（这里只引类型）。
 */

/** 改好的底图样式，键是「深浅色|繁简」。同一个对象交给收着的地图，它就不用重载底图 */
export const styleCache: Record<string, StyleSpecification> = {};

let built = false;
let lost = false;
// 具名函数：同一张画布每次进来都登记，浏览器会自动去重
const markLost = () => {
  lost = true;
};

/**
 * 记下一张建好后会收着复用的地图。显卡资源只要被收回过（开了太多带地图的页面、显卡驱动重启），
 * 这张就不再复用：没归还的会一直空白；归还了的，也可能把上次那个人的行迹一起装回来（2027-01-02 评审实测）。
 */
export const rememberMapCanvas = (c: HTMLCanvasElement) => {
  built = true;
  c.addEventListener("webglcontextlost", markLost);
};

export const isSavedMapLost = () => lost;

/** 有没有建好的地图可以直接拿回来用 */
export const isHistoryMapWarm = () => built && !lost;

/** 仅供测试：回到刚打开网站的样子 */
export const resetHistoryMapWarm = () => {
  built = false;
  lost = false;
  for (const k of Object.keys(styleCache)) delete styleCache[k];
};
