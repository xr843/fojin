import { describe, expect, it } from "vitest";
import { aliveAt, personRole, fixZhuAfterSimplify, formatYears, layoutLanes, packRows, personSpan, foldNameVariants, searchHistory, translationBins, type HistoryPerson, type TranslationItem } from "./historyTimeline";
import { dynastyAt, dynastySpan } from "../data/historyDynasties";

function person(over: Partial<HistoryPerson>): HistoryPerson {
  return { id: "A1", n: "某", dn: "某", alt: [], dy: "唐", sc: "禅", b: null, d: null, monk: true, tr: false, bio: "", te: [], st: [], bios: [], men: [], works: [], wn: 0, ...over };
}

describe("佛教史长卷排布", () => {
  it("生卒俱全：按生卒画条；DILA 记成区间的年份标「约」", () => {
    const xz = person({ n: "玄奘", b: [602, 603], d: [664, 664] });
    expect(personSpan(xz)).toEqual({ start: 602, end: 664, kind: "full", approx: true });
    expect(formatYears(xz, "约")).toBe("约602–664");
    expect(formatYears(person({ b: [638, 638], d: [713, 713] }))).toBe("638–713");
  });

  it("只知卒年：往前推 60 年起头，算推算", () => {
    expect(personSpan(person({ d: [535, 536] }))).toEqual({ start: 475, end: 536, kind: "death", approx: true });
  });

  it("生卒不详：用小传里落在本朝的纪年定位（安世高「建和二年（148）」）", () => {
    const an = person({ dy: "東漢", bio: "桓帝建和二年（148），經西域諸國至洛陽譯經，凡二十餘年" });
    expect(personSpan(an)).toEqual({ start: 138, end: 158, kind: "bio", approx: true });
  });

  it("生卒不详、小传也无纪年：落在朝代上，且不算「某年在世」", () => {
    const p = person({ dy: "北魏 東魏" });
    const s = personSpan(p);
    expect(s).toEqual({ start: 386, end: 534, kind: "dynasty", approx: true });
    expect(aliveAt(s, 500)).toBe(false);
  });

  it("小传里的纪年不在本朝范围内的不采用", () => {
    expect(personSpan(person({ dy: "東漢", bio: "後人於明萬曆（1600）重刻其經" }))?.kind).toBe("dynasty");
  });

  it("分行：时间重叠的人不在同一行，名字占的地方也算", () => {
    const a = person({ id: "a", b: [600, 600], d: [650, 650] });
    const b = person({ id: "b", b: [640, 640], d: [700, 700] });
    const c = person({ id: "c", b: [655, 655], d: [700, 700] });
    const noLabel = packRows([a, b, c], 1, () => 0, 0);
    expect(noLabel.rows).toBe(2);
    expect(noLabel.placed.find((x) => x.person.id === "c")?.row).toBe(0);
    // 名字有 40px 宽：a 的名字写到 690，c（655 起）只能换行
    const withLabel = packRows([a, b, c], 1, () => 40, 0);
    expect(withLabel.rows).toBe(3);
  });

  it("分行：只知朝代的人排在所有有年份的人下面", () => {
    const a = person({ id: "a", b: [600, 600], d: [650, 650] });
    const u = person({ id: "u", dy: "唐" });
    const { placed, rows } = packRows([u, a], 1, () => 0, 0);
    expect(rows).toBe(2);
    expect(placed.find((x) => x.person.id === "u")?.row).toBe(1);
  });

  it("宗派泳道：按既定先后排，每条泳道先占一行标题；不认识的宗派归「其他」", () => {
    const chan = person({ id: "c", sc: "禅", b: [638, 638], d: [713, 713] });
    const tr = person({ id: "t", sc: "译经", b: [602, 602], d: [664, 664] });
    const tr2 = person({ id: "t2", sc: "译经", b: [610, 610], d: [660, 660] });
    const odd = person({ id: "x", sc: "某宗", b: [700, 700], d: [760, 760] });
    const { items, lanes, rows } = layoutLanes([chan, tr, tr2, odd], 1, () => 0, (p) => p.sc);
    expect(lanes.map((l) => [l.key, l.firstRow, l.rows, l.count])).toEqual([
      ["译经", 0, 3, 2],
      ["禅", 3, 2, 1],
      ["其他", 5, 2, 1],
    ]);
    expect(rows).toBe(7);
    expect(items.find((i) => i.person.id === "c")?.row).toBe(4);
    expect(items.find((i) => i.person.id === "x")?.row).toBe(6);
  });

  it("按年代看：不分泳道", () => {
    const { lanes, rows } = layoutLanes([person({ b: [600, 600], d: [650, 650] })], 1, () => 0, null);
    expect(lanes).toEqual([]);
    expect(rows).toBe(1);
  });

  it("译经长河：按十年一格放开元录记了年份的经，界外的不算", () => {
    const it = (y: number): TranslationItem => ({ y, t: "某經", j: "一卷", w: "某", h: "某年", ju: 1, lh: "0000a00" });
    const bins = translationBins([it(403), it(409), it(410), it(1200), it(-5)], 400, 420, 10);
    expect(bins.map((b) => b.map((x) => x.y))).toEqual([[403, 409], [410]]);
  });

  it("朝代：DILA 的「東晉 後秦」取第一个认得的；某年落在哪朝", () => {
    expect(dynastySpan("東晉 後秦")).toEqual([317, 420]);
    expect(dynastySpan("後秦")).toEqual([384, 417]);
    expect(dynastyAt(645)?.name).toBe("唐");
    expect(dynastyAt(270)?.name).toBe("西晉");
  });

  it("繁转简后把表示著述的「着」改回「著」，助词「着」不动", () => {
    expect(fixZhuAfterSimplify("着《佛国记》")).toBe("著《佛国记》");
    expect(fixZhuAfterSimplify("着有《宗镜录》、另着〈唯心诀〉")).toBe("著有《宗镜录》、另著〈唯心诀〉");
    expect(fixZhuAfterSimplify("撰着、所着")).toBe("撰著、所著");
    expect(fixZhuAfterSimplify("随着时代，接着又往南岳")).toBe("随着时代，接着又往南岳");
    expect(fixZhuAfterSimplify("文偃为最着，杂着被编为三十卷")).toBe("文偃为最著，杂著被编为三十卷");
    expect(fixZhuAfterSimplify("讲无量寿经，着安乐集二卷")).toBe("讲无量寿经，著安乐集二卷");
    expect(fixZhuAfterSimplify("随着论疏，接着讲记")).toBe("随着论疏，接着讲记");
  });

  it("身份：比丘尼与僧人同在各宗泳道，凭名单标记显示比丘尼，不会被当成居士或僧", () => {
    expect(personRole(person({ sc: "律", monk: true, f: true, nun: true }))).toBe("nun");
    expect(personRole(person({ sc: "其他", monk: false }))).toBe("lay");
    expect(personRole(person({ tr: true }))).toBe("translator");
  });
});

describe("长卷找人：人物之外还搜译经记录与大事（12-08 读者：输入求那毘地、彦琮、静琬页面没反应）", () => {
  const simp = (x: string) => x.replace(/彥/g, "彦").replace(/靜/g, "静").replace(/經/g, "经").replace(/義淨/g, "义净");
  const people = [person({ id: "A2", n: "義淨", dn: "義淨", tr: true }), person({ id: "A3", n: "安世高", dn: "安清", alt: ["安侯"] })];
  const tr = (over: Partial<TranslationItem>): TranslationItem => ({ y: 492, t: "百喻經", j: "四卷", w: "求那毘地", h: "永明十年", ju: 6, lh: "0536a01", ...over });
  const items = [tr({}), tr({ y: 495, t: "須達長者經" }), tr({ y: 602, t: "眾經目錄", w: "彥琮" }), tr({ y: 700, t: "某經", w: "義淨" })];
  const events = [{ id: "jingwan", y: 607, s: "靜琬刻石經", t: "幽州智泉寺沙門靜琬創刻石藏經板。" }];

  it("名单里有的人：按正名、通称、别名都能找到；简体输入能对上繁体数据", () => {
    expect(searchHistory("义净", people, items, events, simp).people.map((p) => p.id)).toEqual(["A2"]);
    expect(searchHistory("安清", people, items, events, simp).people.map((p) => p.id)).toEqual(["A3"]);
    expect(searchHistory("安侯", people, items, events, simp).people.map((p) => p.id)).toEqual(["A3"]);
  });

  it("名单里没有、但开元录记了译经的译师：给出译经部数与最早年份", () => {
    expect(searchHistory("求那毘地", people, items, events, simp).translators).toEqual([{ w: "求那毘地", n: 2, y: 492 }]);
    expect(searchHistory("彦琮", people, items, events, simp).translators).toEqual([{ w: "彥琮", n: 1, y: 602 }]);
  });

  it("名单里已有的人不再重复列成译师（義淨只出人物一条）", () => {
    const r = searchHistory("义净", people, items, events, simp);
    expect(r.translators).toEqual([]);
  });

  it("大事标题或说明里提到的人：给出那件大事", () => {
    expect(searchHistory("静琬", people, items, events, simp).events.map((e) => e.id)).toEqual(["jingwan"]);
  });

  it("都没有：三类皆空（页面据此显示「未收录」，不能什么都不显示）", () => {
    const r = searchHistory("静婉", people, items, events, simp);
    expect([r.people.length, r.translators.length, r.events.length]).toEqual([0, 0, 0]);
  });

  it("毘/毗 两种写法都能搜到（OpenCC 不归并这对异体）", () => {
    const norm = (x: string) => foldNameVariants(simp(x));
    expect(searchHistory("求那毗地", people, items, events, norm).translators.map((x) => x.w)).toEqual(["求那毘地"]);
    expect(searchHistory("求那毘地", people, items, events, norm).translators.map((x) => x.w)).toEqual(["求那毘地"]);
  });

  it("空白输入不搜", () => {
    const r = searchHistory("  ", people, items, events, simp);
    expect([r.people.length, r.translators.length, r.events.length]).toEqual([0, 0, 0]);
  });
});
