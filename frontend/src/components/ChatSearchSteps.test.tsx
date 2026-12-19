import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import "../i18n";
import ChatSearchSteps from "./ChatSearchSteps";

describe("详细回答等待期：逐行显示正在查什么（借鉴 DILAbot 的检索过程）", () => {
  it("每一步一行：语义检索、逐字查找原文、核对是否够了", () => {
    render(
      <ChatSearchSteps
        steps={[
          { kind: "main", n: 10 },
          { kind: "query", q: "玄奘 五種不翻", n: 2 },
          { kind: "phrase", q: "生善故不翻", n: 1 },
          { kind: "review" },
        ]}
      />,
    );
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toHaveLength(4);
    expect(items[1]).toContain("玄奘 五種不翻");
    expect(items[2]).toContain("生善故不翻");
    // 原文逐字查找与语义检索要分得出来
    expect(items[2]).not.toEqual(items[1]?.replace("玄奘 五種不翻", "生善故不翻"));
  });

  it("第二版工具：只查经律论、翻开某部书、列著述、查辞典，各有自己的说法", () => {
    render(
      <ChatSearchSteps
        steps={[
          { kind: "root", q: "三性", n: 3 },
          { kind: "read", q: "《中論》二諦", n: 2 },
          { kind: "works", q: "鳩摩羅什", n: 53 },
          { kind: "dict", q: "止觀", n: 0 },
        ]}
      />,
    );
    const items = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(items[0]).toContain("三性");
    expect(items[1]).toContain("《中論》二諦");
    expect(items[2]).toContain("53");
    expect(items[3]).toContain("止觀");
    expect(new Set(items).size).toBe(4);
    // 没有落进默认的「看资料够不够」，也没有露出翻译键名
    expect(items.join()).not.toMatch(/chat\.step|够不够|enough/);
  });

  it("没查到的那一步也要说清楚，不是空着", () => {
    render(<ChatSearchSteps steps={[{ kind: "phrase", q: "某某某", n: 0 }]} />);
    expect(screen.getByRole("listitem").textContent).toMatch(/某某某/);
  });

  it("步骤多时只留最近几步，不把等待区撑得很高", () => {
    const steps = Array.from({ length: 12 }, (_, i) => ({ kind: "phrase" as const, q: `短語${i}`, n: 1 }));
    render(<ChatSearchSteps steps={steps} />);
    const items = screen.getAllByRole("listitem");
    expect(items.length).toBeLessThanOrEqual(6);
    expect(items[items.length - 1].textContent).toContain("短語11");
  });

  it("没有步骤时什么都不渲染（普通回答）", () => {
    const { container } = render(<ChatSearchSteps steps={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
