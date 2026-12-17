import { describe, expect, it } from "vitest";
import { fitSourceNames, pickHan, questionPool, sourceNamePool, staticQuery } from "./homeShowcase";

describe("pickHan", () => {
  it("简体界面用简体版", () => {
    expect(pickHan("攝大乘論", "摄大乘论", "zh")).toBe("摄大乘论");
    expect(pickHan("攝大乘論", "摄大乘论", "en")).toBe("摄大乘论");
  });
  it("繁体界面保留原文", () => {
    expect(pickHan("攝大乘論", "摄大乘论", "zh-Hant")).toBe("攝大乘論");
  });
  it("旧缓存没有简体版时回退原文", () => {
    expect(pickHan("攝大乘論", undefined, "zh")).toBe("攝大乘論");
  });
});

describe("fitSourceNames", () => {
  it("两个短名能放下就都放", () => {
    expect(fitSourceNames(["CBETA", "佛光大辞典", "SuttaCentral 巴利三藏"], 9.5)).toEqual(["CBETA", "佛光大辞典"]);
  });
  it("第一个名字就很长时只放这一个，不再拼第二个", () => {
    expect(fitSourceNames(["佛光山电子大藏经", "巴利专名辞典", "CBETA"], 9.5)).toEqual(["佛光山电子大藏经"]);
  });
  it("排在前面的名字太长、一个都放不下时，先用后面放得下的，免得卡片上是半截名字", () => {
    expect(fitSourceNames(["Gotama AI 早期佛教人工智能研究平台与语料库", "犍陀罗语辞典"], 9.5)).toEqual(["犍陀罗语辞典"]);
  });
  it("全都太长时仍给一个，由样式截断", () => {
    expect(fitSourceNames(["旭日全球佛教研究网络出版物与资料汇编"], 9.5)).toEqual(["旭日全球佛教研究网络出版物与资料汇编"]);
  });
  it("空数组返回空", () => {
    expect(fitSourceNames([], 9.5)).toEqual([]);
  });
});

describe("卡片内容按界面语言取", () => {
  const chat = { questions: ["日莲宗与净土真宗有何差别？"], questions_hant: ["日蓮宗與淨土真宗有何差別？"] };
  const sources = {
    sources: 667,
    texts: 1,
    names: ["天台教學辭典"],
    names_i18n: [{ hans: "天台教学辞典", hant: "天台教學辭典", en: "Tiantai Teachings Dictionary" }],
  };

  it("简体、繁体各取各的", () => {
    expect(questionPool(chat, "zh")).toEqual(chat.questions);
    expect(questionPool(chat, "zh-Hant")).toEqual(chat.questions_hant);
    expect(sourceNamePool(sources, "zh")).toEqual(["天台教学辞典"]);
    expect(sourceNamePool(sources, "zh-Hant")).toEqual(["天台教學辭典"]);
  });

  it("英文界面：不给中文问题（改用英文静态文案），数据源给英文名", () => {
    expect(questionPool(chat, "en")).toEqual([]);
    expect(sourceNamePool(sources, "en")).toEqual(["Tiantai Teachings Dictionary"]);
  });

  it("后端还是旧版（滚动部署、Redis 旧缓存）时：中文界面退回原字段，英文界面不硬塞中文", () => {
    const oldChat = { questions: chat.questions };
    const oldSources = { sources: 667, texts: 1, names: ["天台教學辭典"] };
    expect(questionPool(oldChat, "zh-Hant")).toEqual(chat.questions);
    expect(sourceNamePool(oldSources, "zh")).toEqual(["天台教學辭典"]);
    expect(sourceNamePool(oldSources, "en")).toEqual([]);
  });

  it("英文静态文案写着的问题、词条可以带去；中文的「例如：…」不带", () => {
    expect(staticQuery('What does "form is emptiness" mean?', "en")).toBe('What does "form is emptiness" mean?');
    expect(staticQuery("prajñā — wisdom, clear insight", "en")).toBe("prajñā");
    expect(staticQuery("例如：「心经」中「色即是空」是什么意思？", "zh")).toBeNull();
  });

  it("英文文案没加载到、退回中文时也不带，免得拿一整句「例如：…」去查辞典", () => {
    expect(staticQuery("例如：「般若」——照见诸法实相的智慧", "en")).toBeNull();
  });

  it("没有数据时返回空数组", () => {
    expect(questionPool(null, "zh")).toEqual([]);
    expect(sourceNamePool(undefined, "zh")).toEqual([]);
  });
});
