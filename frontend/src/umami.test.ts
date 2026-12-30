// 2026-11-22：访问统计把网址整串记下，/chat?q=<整句提问>、贴进搜索框的大段原文都进了统计库。
// 发送前去掉超过 20 字的 q / quote；短关键词（搜索词、辞典词）与 utm 等其他参数照留。
import { describe, expect, it } from "vitest";
import { beforeSend, scrubTrackedUrl, TRACKED_DOMAINS } from "./umami";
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

  it("网页标题不夹带长搜索词与分享出去的提问；普通标题照留", () => {
    const long = "请解释这句话的意思与出处一时婆伽婆一切智人在王舍城";
    expect(beforeSend("event", { url: `/search?q=${encodeURIComponent(long)}`, title: long }).title).toBe("");
    expect(beforeSend("event", { url: href(`/search?q=${encodeURIComponent(long)}`), title: long }).title).toBe("");
    expect(beforeSend("event", { url: href("/share/qa/abc"), title: "什么是空" }).title).toBe("");
    expect(beforeSend("event", { url: href("/search?q=x"), title: "x - 搜索" }).title).toBe("x - 搜索");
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
