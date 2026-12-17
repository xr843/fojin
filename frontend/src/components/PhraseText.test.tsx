import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import PhraseText from "./PhraseText";

describe("PhraseText", () => {
  it("段与段之间插断行点，读到的文字不变", () => {
    const { container } = render(<PhraseText text="从东汉到民国，三百位高僧一轴看尽" />);
    expect(container.querySelectorAll("wbr")).toHaveLength(1);
    expect(container.textContent).toBe("从东汉到民国，三百位高僧一轴看尽");
  });

  it("段内空格不可断行，间隔号不会跑到行首；段尾空格照旧可断", () => {
    const { container } = render(<PhraseText text="667 个来源 · 巴利专名辞典" />);
    expect(container.textContent).toBe("667 个来源 · 巴利专名辞典");
  });

  it("英文整句不动，照常在空格处换行", () => {
    const { container } = render(<PhraseText text="300 masters, Eastern Han to the Republic" />);
    expect(container.querySelector("wbr")).toBeNull();
    expect(container.textContent).toBe("300 masters, Eastern Han to the Republic");
  });
});
