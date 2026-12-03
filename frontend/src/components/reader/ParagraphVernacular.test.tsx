import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios";
import ParagraphVernacular from "./ParagraphVernacular";
import { __resetVernacularQueue } from "./vernacularQueue";
import { useAuthStore } from "../../stores/authStore";

const getVernacular = vi.fn();
vi.mock("../../api/client", async (orig) => ({
  ...(await orig<typeof import("../../api/client")>()),
  getVernacular: (...args: unknown[]) => getVernacular(...args),
}));

// ---- 可控的 IntersectionObserver ----
type IOEntry = { cb: IntersectionObserverCallback; els: Set<Element> };
let observers: IOEntry[] = [];
class FakeIO {
  entry: IOEntry;
  constructor(cb: IntersectionObserverCallback) {
    this.entry = { cb, els: new Set() };
    observers.push(this.entry);
  }
  observe(el: Element) { this.entry.els.add(el); }
  unobserve(el: Element) { this.entry.els.delete(el); }
  disconnect() { this.entry.els.clear(); }
  takeRecords() { return []; }
}
function setVisible(visible: boolean, which?: (el: Element) => boolean) {
  act(() => {
    for (const o of observers) {
      const els = [...o.els].filter((el) => !which || which(el));
      if (els.length === 0) continue;
      o.cb(els.map((target) => ({ target, isIntersecting: visible }) as IntersectionObserverEntry), {} as IntersectionObserver);
    }
  });
}

function ok(translation: string, extra: Partial<{ uncertain: boolean; cached: boolean }> = {}) {
  return { translation, uncertain: false, model: "m", prompt_version: "v1", cached: false, ...extra };
}
function http429(data: unknown) {
  const res = { status: 429, data, statusText: "", headers: {}, config: { headers: new AxiosHeaders() } } as AxiosResponse;
  return new AxiosError("429", "ERR_BAD_REQUEST", undefined, undefined, res);
}
const QUOTA = { detail: "今日逐段白话额度已用完", code: "vernacular_paragraph_quota", limit: 150 };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const renderPV = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

beforeEach(() => {
  observers = [];
  vi.stubGlobal("IntersectionObserver", FakeIO);
  getVernacular.mockReset();
  __resetVernacularQueue();
  useAuthStore.setState({ token: null, user: null });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ParagraphVernacular", () => {
  it("进入视口前不请求；进入后以 paragraph 模式请求并带语境", async () => {
    getVernacular.mockResolvedValue(ok("如是我闻。"));
    renderPV(<ParagraphVernacular textId={7} paragraph="如是我聞。" before="前文" after="後文" />);
    await act(async () => {});
    expect(getVernacular).not.toHaveBeenCalled();
    setVisible(true);
    await screen.findByText("如是我闻。");
    expect(getVernacular).toHaveBeenCalledTimes(1);
    expect(getVernacular).toHaveBeenCalledWith({
      text_id: 7, sentence: "如是我聞。", before: "前文", after: "後文", mode: "paragraph",
    });
  });

  it("提前一屏：IntersectionObserver 的 rootMargin 上下各外扩 100%", () => {
    const spy = vi.fn();
    vi.stubGlobal("IntersectionObserver", class extends FakeIO {
      constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) { super(cb); spy(opts); }
    });
    renderPV(<ParagraphVernacular textId={7} paragraph="如是我聞。" />);
    expect(spy).toHaveBeenCalledWith({ rootMargin: "100% 0px 100% 0px" });
  });

  it("全页同时在飞 ≤ 2", async () => {
    const ds = [deferred(), deferred(), deferred()];
    let i = 0;
    getVernacular.mockImplementation(() => ds[i++].promise);
    renderPV(
      <>
        <ParagraphVernacular textId={7} paragraph="甲。" />
        <ParagraphVernacular textId={7} paragraph="乙。" />
        <ParagraphVernacular textId={7} paragraph="丙。" />
      </>,
    );
    setVisible(true);
    await act(async () => {});
    expect(getVernacular).toHaveBeenCalledTimes(2);
    await act(async () => { ds[0].resolve(ok("一")); });
    await waitFor(() => expect(getVernacular).toHaveBeenCalledTimes(3));
    await act(async () => { ds[1].resolve(ok("二")); ds[2].resolve(ok("三")); });
    expect(await screen.findByText("三")).toBeInTheDocument();
  });

  it("长段切块逐块请求、按序拼接；完整标签只在 fullLabel 时显示", async () => {
    const para = "字".repeat(149) + "。" + "言".repeat(149) + "。";
    getVernacular.mockImplementation(async ({ sentence }: { sentence: string }) =>
      ok(sentence.startsWith("字") ? "【第一块】" : "【第二块】"));
    renderPV(
      <>
        <ParagraphVernacular textId={7} paragraph={para} fullLabel />
        <ParagraphVernacular textId={7} paragraph="短。" />
      </>,
    );
    setVisible(true);
    expect(await screen.findByText("【第一块】【第二块】")).toBeInTheDocument();
    const calls = getVernacular.mock.calls.map((c) => c[0].sentence);
    expect(calls.filter((s: string) => s !== "短。")).toEqual(["字".repeat(149) + "。", "言".repeat(149) + "。"]);
    expect(calls.every((s: string) => s.length <= 200)).toBe(true);
    expect(screen.getAllByText("AI 白话 · 仅供参考，以原文为准")).toHaveLength(1);
    expect(screen.getAllByText("AI 白话")).toHaveLength(1);
  });

  it("逐句返回（para-v2）：按序拼接 sentences 显示", async () => {
    getVernacular.mockResolvedValue({
      ...ok("旧字段不该被用"),
      prompt_version: "para-v2",
      sentences: ["【第一句白话】", "【第二句白话】", "【第三句白话】"],
    });
    renderPV(<ParagraphVernacular textId={7} paragraph="一句。二句。三句。" />);
    setVisible(true);
    expect(await screen.findByText("【第一句白话】【第二句白话】【第三句白话】")).toBeInTheDocument();
    expect(screen.queryByText(/旧字段不该被用/)).toBeNull();
  });

  it("服务端判缺句（两次都不合格 → 5xx）：显示「白话暂不可用 · 重试」", async () => {
    const res = { status: 503, data: { detail: "AI 服务暂时不可用" }, statusText: "", headers: {}, config: { headers: new AxiosHeaders() } } as AxiosResponse;
    getVernacular.mockRejectedValueOnce(new AxiosError("503", "ERR_BAD_RESPONSE", undefined, undefined, res));
    renderPV(<ParagraphVernacular textId={7} paragraph="宣詔第九。速赴上京。" />);
    setVisible(true);
    expect(await screen.findByText(/白话暂不可用/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });

  it("任一块 uncertain → 提示对照原文与注疏", async () => {
    getVernacular.mockResolvedValue(ok("译文", { uncertain: true }));
    renderPV(<ParagraphVernacular textId={7} paragraph="難解之句。" />);
    setVisible(true);
    expect(await screen.findByText("AI 对这段的理解没有把握，请对照原文与注疏")).toBeInTheDocument();
  });

  it("失败显示一行可重试，重试后成功；限流 429（无额度标记）也按失败处理", async () => {
    getVernacular.mockRejectedValueOnce(http429({ detail: "请求频率超限，请稍后再试" }));
    getVernacular.mockResolvedValueOnce(ok("重试成功"));
    renderPV(<ParagraphVernacular textId={7} paragraph="句。" />);
    setVisible(true);
    expect(await screen.findByText(/白话暂不可用/)).toBeInTheDocument();
    expect(screen.queryByText(/今日白话额度已用完/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("重试成功")).toBeInTheDocument();
    expect(getVernacular).toHaveBeenCalledTimes(2);
  });

  it("部分块失败时不显示半段译文", async () => {
    getVernacular.mockResolvedValueOnce(ok("【半段】"));
    getVernacular.mockRejectedValueOnce(new Error("503"));
    renderPV(<ParagraphVernacular textId={7} paragraph={"字".repeat(149) + "。" + "言".repeat(149) + "。"} />);
    setVisible(true);
    expect(await screen.findByText(/白话暂不可用/)).toBeInTheDocument();
    expect(screen.queryByText(/【半段】/)).toBeNull();
  });

  it("额度用尽：停止全页后续请求，提示只出现一次，游客带登录入口", async () => {
    const first = deferred();
    getVernacular.mockImplementationOnce(() => first.promise);
    getVernacular.mockImplementation(async () => ok("不该出现"));
    renderPV(
      <>
        <ParagraphVernacular textId={7} paragraph="甲。" />
        <ParagraphVernacular textId={7} paragraph="乙。" />
        <ParagraphVernacular textId={7} paragraph="丙。" />
      </>,
    );
    // 只让第一段进视口，撞额度
    setVisible(true, (el) => el === document.querySelectorAll(".paragraph-vernacular")[0]);
    await act(async () => { first.reject(http429(QUOTA)); });
    expect(await screen.findByText(/今日白话额度已用完/)).toBeInTheDocument();
    // 其余段落再进视口也不请求
    setVisible(true);
    await act(async () => {});
    expect(getVernacular).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText(/今日白话额度已用完/)).toHaveLength(1);
    expect(screen.getByRole("link", { name: "登录后每天可读更多" })).toHaveAttribute("href", "/login");
    expect(screen.queryByText("不该出现")).toBeNull();
  });

  it("两段同时撞额度，提示仍只出现一次", async () => {
    getVernacular.mockRejectedValue(http429(QUOTA));
    renderPV(
      <>
        <ParagraphVernacular textId={7} paragraph="甲。" />
        <ParagraphVernacular textId={7} paragraph="乙。" />
      </>,
    );
    setVisible(true);
    await screen.findByText(/今日白话额度已用完/);
    await act(async () => {});
    expect(getVernacular).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText(/今日白话额度已用完/)).toHaveLength(1);
  });

  it("登录用户撞额度不显示登录入口", async () => {
    useAuthStore.setState({ token: "t", user: { id: 1, username: "u" } as never });
    getVernacular.mockRejectedValue(http429(QUOTA));
    renderPV(<ParagraphVernacular textId={7} paragraph="甲。" />);
    setVisible(true);
    expect(await screen.findByText(/今日白话额度已用完/)).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("滚出视口时撤回尚未发出的块", async () => {
    const ds = [deferred(), deferred()];
    let i = 0;
    getVernacular.mockImplementation(() => ds[i++].promise);
    renderPV(
      <>
        <ParagraphVernacular textId={7} paragraph="甲。" />
        <ParagraphVernacular textId={7} paragraph="乙。" />
        <ParagraphVernacular textId={7} paragraph="丙。" />
      </>,
    );
    setVisible(true);
    await act(async () => {});
    expect(getVernacular).toHaveBeenCalledTimes(2);
    // 第三段（排队中）滚出视口，然后前两段完成：第三段不应再发请求
    setVisible(false, (el) => el === document.querySelectorAll(".paragraph-vernacular")[2]);
    await act(async () => { ds[0].resolve(ok("一")); ds[1].resolve(ok("二")); });
    await screen.findByText("二");
    expect(getVernacular).toHaveBeenCalledTimes(2);
  });
});
