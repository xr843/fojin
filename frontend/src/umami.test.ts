// 2026-11-22：访问统计把网址整串记下，/chat?q=<整句提问>、贴进搜索框的大段原文都进了统计库。
// 发送前去掉超过 20 字的参数值；短关键词（搜索词、辞典词）与 utm 照留，网页标题与 # 后面的内容一律不记。
import { describe, expect, it } from "vitest";
import { beforeSend, scrubTrackedUrl, TRACKED_DOMAINS } from "./umami";
import { buildAskAiUrl } from "./utils/searchAskAi";
import { trackedText } from "./utils/trackedText";

const href = (path: string) => `https://fojin.app${path}`;

describe("scrubTrackedUrl", () => {
  it("长提问从网址里去掉，utm 与其他参数照留", () => {
    const q = encodeURIComponent("请解释这句话的意思与出处：一时婆伽婆一切智人在王舍城耆阇崛山中");
    const out = scrubTrackedUrl(href(`/chat?q=${q}&send=1&utm_source=fojin.ai&utm_medium=trace`));
    expect(out).toBe(href("/chat?send=1&utm_source=fojin.ai&utm_medium=trace"));
  });

  it("短关键词保留", () => {
    const u = href(`/search?q=${encodeURIComponent("金刚经")}`);
    expect(scrubTrackedUrl(u)).toBe(u);
  });

  it("quote 参数同样处理；没有查询串、不是网址都原样返回", () => {
    const q = encodeURIComponent("一时婆伽婆一切智人在王舍城耆阇崛山中以神通力");
    expect(scrubTrackedUrl(href(`/texts/7/read?juan=1&quote=${q}`))).toBe(href("/texts/7/read?juan=1"));
    expect(scrubTrackedUrl(href("/chat"))).toBe(href("/chat"));
    expect(scrubTrackedUrl("")).toBe("");
  });
});

// 隐私说明承诺：提问的文字不进统计，搜索词只有 20 字以内的会。
describe("privacy promise", () => {
  it("问答页的提问再短也不留", () => {
    expect(scrubTrackedUrl(href(`/chat?q=${encodeURIComponent("什么是空")}`))).toBe(href("/chat"));
  });

  it("搜索页「问小津」把原文放在 context 里，也不留；结尾多一个斜杠同样处理", () => {
    const u = buildAskAiUrl("我母亲最近身体不好", "passage", "这段话出自哪里");
    expect(scrubTrackedUrl(href(u))).toBe(href("/chat"));
    expect(scrubTrackedUrl(href("/chat/?q=x&s=12&master=huineng"))).toBe(href("/chat/?s=12&master=huineng"));
  });

  it("其他页面的长文字不论参数叫什么都去掉，重复的参数逐个看", () => {
    const long = encodeURIComponent("空".repeat(21));
    expect(scrubTrackedUrl(href(`/sources?try=${long}&lang=zh`))).toBe(href("/sources?lang=zh"));
    expect(scrubTrackedUrl(href(`/search?q=a&q=${long}`))).toBe(href("/search?q=a"));
  });

  it("# 后面的内容（重置密码的令牌）不进统计", () => {
    expect(scrubTrackedUrl(href("/reset-password#token=abc"))).toBe(href("/reset-password"));
    expect(scrubTrackedUrl("/login?token=abc")).toBe("/login");
  });

  it("网页标题一律不记：换页时旧标题会配着新网址发出去", () => {
    const sent = beforeSend("event", { url: href("/search?q=空"), title: "我母亲最近身体不好 — 搜索", referrer: href("/chat?context=x") });
    expect(sent).toEqual({ url: href("/search?q=空"), title: "", referrer: href("/chat") });
  });

  it("事件里的长文字只留字数", () => {
    expect(trackedText("keyword", " 金刚经 ")).toEqual({ keyword: "金刚经" });
    expect(trackedText("keyword", "空".repeat(21))).toEqual({ chars: 21 });
  });
});

describe("TRACKED_DOMAINS", () => {
  it("只有 fojin.app 上报，镜像站与本机开发不上报", () => {
    expect(TRACKED_DOMAINS.split(",")).toEqual(["fojin.app", "www.fojin.app"]);
  });
});
