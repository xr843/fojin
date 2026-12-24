import { describe, expect, it } from "vitest";
import { reflowText } from "./textReflow";

/**
 * CBETA 按原书版面硬折行，正文行可能恰好断在「記／譯／造」等字上，只看行内字形就会被当成署名
 * （靠右、灰字）、卷题或品题，把一段话拦腰切开。2026-12-24 读者反馈：增壹阿含經卷二十九。
 * 样本都取自 CBETA 原文的实际折行。
 */
const STRUCTURAL = ["byline", "juan", "section", "head"];
const structural = (raw: string) => reflowText(raw).filter((s) => STRUCTURAL.includes(s.type));
const texts = (raw: string, type: string) =>
  reflowText(raw).flatMap((s) => (s.type === type && "text" in s ? [s.text] : []));

describe("reflowText — 段落里没说完的行不当标题/署名", () => {
  it("增壹阿含經卷二十九：「世尊前記 / 言：…」接成一段", () => {
    const raw =
      "世尊告曰：「舍利弗比丘神力最大。」\n\n龍王白佛言：「世尊前記\n言：『目連比丘神足第一，無過是者。』」\n\n世尊告曰：「龍王當知，有四神足。\n";
    expect(structural(raw)).toEqual([]);
    expect(texts(raw, "prose")).toContain("龍王白佛言：「世尊前記言：『目連比丘神足第一，無過是者。』」");
  });

  it("段落中间行：增壹阿含經卷二十六「…今日以造 / 鐵厨」", () => {
    const raw = "爾時。\n\n是時，釋\n提桓因告自在天子曰：「毘沙門今日以造\n鐵厨，與佛、比丘僧作飯食。\n";
    expect(structural(raw)).toEqual([]);
  });

  it("行内没有任何标点、只能靠上下文判断的行", () => {
    const raw =
      "爾時。\n\n雒陽譯三卷。名毘摩羅詰經。第五後秦姚興\n弘始八年三藏沙門鳩摩羅什於常安大寺譯\n三卷。名維摩詰所說經。即今所釋之本是也。\n";
    expect(structural(raw)).toEqual([]);
  });

  it("段落首行：「又有四種請問記 / 論，…」与单字「疏」", () => {
    expect(structural("爾時。\n\n又有四種請問記\n論，能斷所疑，能悟未悟，又能任持勝決擇\n")).toEqual([]);
    expect(structural("爾時。\n\n疏\n「心性既一」下，二正結。先以本難末、後「事法\n")).toEqual([]);
  });

  it("正文里引到「卷十四云：」不当卷题，整句以（二）开头不当品题", () => {
    expect(structural("爾時。\n\n《五分》卷十四云：\n「若比丘尼著卑身衣波逸提。」\n")).toEqual([]);
    expect(structural("爾時。\n\n（二）降伏須得方便。若無方便，妄心愈熾。\n降伏者，乃大而化之之謂耳。\n")).toEqual([]);
  });

  it("接起来的段落 offsets 逐字对回原文", () => {
    const raw = "爾時。\n\n龍王白佛言：「世尊前記\n言：『目連比丘神足第一，無過是者。』」\n";
    for (const s of reflowText(raw)) {
      if ("offsets" in s) s.offsets.forEach((off, k) => expect(raw[off]).toBe(s.text[k]));
    }
  });
});

describe("reflowText — 真标题、真署名照旧", () => {
  it("攝頌末尾没有句号，其下的品题与（一）仍是标题（增壹阿含經卷十九）", () => {
    const raw =
      "增壹阿含經卷第十九\n\n阿夷、法本末舍利、婆迦梨\n增壹阿含經等趣四諦品第二十七\n（一）\n\n聞如是：\n";
    expect(texts(raw, "section")).toEqual(["增壹阿含經等趣四諦品第二十七", "（一）"]);
  });

  it("空行之后的署名（大般若經卷二）仍是署名", () => {
    const raw = "大般若波羅蜜多經卷第二\n\n三藏法師玄奘奉　詔譯\n初分緣起品第一之二\n\n爾時，\n";
    expect(texts(raw, "byline")).toEqual(["三藏法師玄奘奉　詔譯"]);
    expect(texts(raw, "section")).toEqual(["初分緣起品第一之二"]);
  });

  it("音义里短标题连排：经名下的撰者仍是署名（一切經音義）", () => {
    const raw = "爾時。\n\n躑躅。\n幻士仁賢經\n玄應撰\n\n";
    expect(texts(raw, "byline")).toEqual(["玄應撰"]);
  });

  it("自成一段的品题仍是标题", () => {
    expect(texts("爾時。\n\n○化城喻品第七\n本具圓明淨覺身，元非因果及根塵。\n", "section")).toEqual(["○化城喻品第七"]);
  });

  it("上一行没有句末标点时，紧跟的标题不并进正文", () => {
    // 金剛經彙纂卷二、七十空性論科攝、聖恩寺志：标题前没有空行
    expect(texts("爾時。\n\n下節，正明所以如：\n○究竟無我分第十七\n\n直下究竟。\n", "section")).toEqual(["○究竟無我分第十七"]);
    expect(texts("爾時。\n\n諸行無常、\n（一）緣起\n\n問：何謂。\n", "section")).toEqual(["（一）緣起"]);
    expect(texts("爾時。\n\n康熙某年，住持沙門弘璧立石\n華嚴壇碑記\n\n蓋聞寶輪香海，\n", "byline")).toEqual(["華嚴壇碑記"]);
  });

  it("带句读的编号条目仍一条一行（四分比丘尼戒本註解）", () => {
    const raw = "爾時。\n\n七滅諍法。\n（1）現前毘尼。\n（2）憶念毘尼。\n（3）不癡毘尼。\n";
    expect(texts(raw, "prose")).toEqual(["爾時。", "七滅諍法。", "（1）現前毘尼。", "（2）憶念毘尼。", "（3）不癡毘尼。"]);
  });

  it("以「；」收尾的编号条目同样一条一行", () => {
    const raw = "爾時。\n\n略有四種。\n（一）有善；\n（二）有車；\n（三）有螺；\n";
    expect(texts(raw, "prose").slice(-3)).toEqual(["（一）有善；", "（二）有車；", "（三）有螺；"]);
  });

  it("独立一行的「記」不粘到上一篇末尾", () => {
    const segs = reflowText("爾時。\n\n欲速而落今時之行戶也。\n記\n\n大覺寺無盡燈。\n");
    expect(segs.find((s) => s.type === "section")).toMatchObject({ text: "記" });
    expect(structural("爾時。\n\n右承奉郎，魏承貫謹\n記\n\n")).toEqual([]);
  });

  it("署名紧接经文时不并进经文（「奉　詔譯」）", () => {
    const raw = "經卷第三\n\n明教大師臣天息災奉　詔譯\n如是我聞：一時，佛在舍衛國。\n";
    expect(texts(raw, "byline")).toEqual(["明教大師臣天息災奉　詔譯"]);
  });
});
