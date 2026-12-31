import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { HelmetProvider } from "react-helmet-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import TransparencyPage from "./TransparencyPage";
import type { VerificationMetrics, VerificationMonth, VerificationReport } from "../api/transparency";

const getVerificationReport = vi.fn();
vi.mock("../api/transparency", () => ({
  getVerificationReport: () => getVerificationReport(),
}));

function metrics(over: Partial<VerificationMetrics> = {}): VerificationMetrics {
  return {
    answers: 0,
    answers_with_citations: 0,
    citations_written: 0,
    citations_corrected: 0,
    citation_correction_rate: null,
    answers_quote_measured: 0,
    quotes_examined: 0,
    quotes_verbatim: 0,
    quotes_downgraded: 0,
    verbatim_rate: null,
    small_sample: true,
    ...over,
  };
}

function month(m: string, over: Partial<VerificationMonth> = {}): VerificationMonth {
  return { month: m, partial: false, ...metrics(over), ...over };
}

const REPORT: VerificationReport = {
  generated_at: "2026-12-03T04:00:00+00:00",
  timezone: "Asia/Shanghai",
  small_sample_threshold: 30,
  months: [
    month("2026-08"), // 最早的月份没有记录：不显示（表尾的「无记录」像没做完）
    month("2026-09", {
      answers: 1441,
      answers_with_citations: 1049,
      citations_written: 3091,
      citations_corrected: 73,
      citation_correction_rate: 0.0236,
      answers_quote_measured: 1441,
      quotes_examined: 2181,
      quotes_verbatim: 1966,
      quotes_downgraded: 215,
      verbatim_rate: 0.9014,
      small_sample: false,
    }),
    month("2026-10"), // no rows at all
    month("2026-11", {
      answers: 2742,
      answers_with_citations: 2052,
      citations_written: 6694,
      citations_corrected: 90,
      citation_correction_rate: 0.0134,
      answers_quote_measured: 2742,
      quotes_examined: 5083,
      quotes_verbatim: 4847,
      quotes_downgraded: 236,
      verbatim_rate: 0.9536,
      small_sample: false,
    }),
    month("2026-12", {
      partial: true,
      answers: 20,
      answers_with_citations: 12,
      citations_written: 30,
      citations_corrected: 1,
      citation_correction_rate: 0.0333,
      answers_quote_measured: 15,
      quotes_examined: 40,
      quotes_verbatim: 36,
      quotes_downgraded: 4,
      verbatim_rate: 0.9,
      small_sample: true,
    }),
  ],
  totals: metrics({ answers: 2762, quotes_examined: 5123, quotes_verbatim: 4883, quotes_downgraded: 240, verbatim_rate: 0.9532, small_sample: false }),
};

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <HelmetProvider>
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TransparencyPage />
        </MemoryRouter>
      </QueryClientProvider>
    </HelmetProvider>,
  );
}

describe("AI 问答核对率报告页", () => {
  it("按月列出逐字一致率与出处改正率，最新月份在上，本月与小样本打标", async () => {
    getVerificationReport.mockResolvedValue(REPORT);
    renderPage();

    expect(screen.getByRole("heading", { level: 1, name: "AI 问答核对率报告" })).toBeInTheDocument();
    // 讲清楚核对的范围（引号后紧跟出处、12 字以上）和时机（写完那一刻，不是「读者看到之前」）
    expect(screen.getByText(/引号后紧跟出处、12 字以上的引文都逐字核对过，对不上的会去掉引号。回答是边写边显示的，核对在写完的那一刻进行/)).toBeInTheDocument();

    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row").slice(1); // drop header
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent)).toEqual([
      "2026-12本月至今样本少",
      "2026-11",
      "2026-10", // empty month in the middle stays: no rule-fix tag either
      "2026-09规则修正前", // verifier rules changed in 2026-10 — not comparable
    ]);
    expect(screen.getByText(/标「规则修正前」的月份.*不宜直接比较/)).toBeInTheDocument();
    // 局限分两组短句列出：没核对到的引文 6 条、读数字时的提醒 5 条（原先是一整段）
    const lists = [...document.querySelectorAll<HTMLElement>(".transparency-list")];
    expect(lists).toHaveLength(2);
    expect(within(lists[0]).getAllByRole("listitem")).toHaveLength(6);
    expect(within(lists[0]).getByText("两段引文共用一条出处时，只核对其中一段。")).toBeInTheDocument();
    expect(within(lists[1]).getAllByRole("listitem")).toHaveLength(5);
    expect(within(lists[1]).getByText(/逐字一致只说明这段话确实见于所引经典，不代表解释一定正确/)).toBeInTheDocument();
    expect(screen.queryByText(/统计范围与局限/)).toBeNull();
    // 回答数只含登录用户，定义里写明
    expect(screen.getByText(/游客的回答不保存，不在统计内/)).toBeInTheDocument();

    const nov = rows[1];
    expect(within(nov).getByText("95.4%")).toBeInTheDocument();
    expect(within(nov).getByText("1.3%")).toBeInTheDocument();
    expect(within(nov).getByText("90 / 6,694 条")).toBeInTheDocument();
    expect(nov.querySelector(".transparency-bar > span")?.getAttribute("style")).toContain("95.36");

    // 只有部分回答记录了引文段数时，写明分母
    expect(within(rows[0]).getByText("按 15 / 20 条有记录的回答计")).toBeInTheDocument();
    // 完全没有数据的月份：显示「无记录」，不显示 0% 之类的假比例
    expect(within(rows[2]).getByText("无记录")).toBeInTheDocument();
    expect(within(rows[2]).queryByText(/%/)).toBeNull();

    // 合计一句话
    expect(screen.getByText(/核对过的 5,123 段引文里，95\.3% 与所引经卷原文逐字一致；另外 240 段/)).toBeInTheDocument();
    expect(screen.getByText(/回答不足 30 条/)).toBeInTheDocument();
    expect(screen.getByText(/数据更新于 2026\/12\/3 12:00:00/)).toBeInTheDocument();
  });

  it("接口失败时给出提示，定义部分照常显示", async () => {
    getVerificationReport.mockRejectedValue(new Error("boom"));
    renderPage();
    expect(await screen.findByText("数据暂时取不到，请稍后再试。")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "各项指标的定义" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
