/** 板块图标两种用法：首页功能卡（大）与导航、底部栏（小，包一层 antd 的 .anticon）。 */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { AskIcon, DictIcon, HistoryIcon, ReadIcon, SourcesIcon } from "./HomeFeatureIcons";

describe("HomeFeatureIcons", () => {
  it("卡片用法：直接是带 home-feature-icon 的 svg，样式由 home.css 管", () => {
    const { container } = render(<AskIcon />);
    expect(container.firstElementChild?.tagName.toLowerCase()).toBe("svg");
    expect(container.querySelector("svg")?.classList.contains("home-feature-icon")).toBe(true);
  });

  it("导航用法：包在 .anticon 里（antd 按钮据此对齐和留间距），不带卡片那套样式，对读屏隐藏", () => {
    for (const C of [AskIcon, ReadIcon, DictIcon, SourcesIcon, HistoryIcon]) {
      const { container } = render(<C nav />);
      const wrap = container.firstElementChild!;
      expect(wrap.tagName.toLowerCase()).toBe("span");
      expect(wrap.className).toBe("anticon fj-nav-icon");
      expect(wrap.getAttribute("aria-hidden")).toBe("true");
      expect(wrap.querySelector("svg")?.classList.contains("home-feature-icon")).toBe(false);
    }
  });
});
