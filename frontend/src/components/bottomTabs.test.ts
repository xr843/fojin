import { describe, expect, it } from "vitest";
import { activeBottomTab, bottomTabsHidden } from "./bottomTabs";

describe("底部 Tab 在哪些页面不显示", () => {
  it("阅读页与问答页（含子路由）隐藏——它们有自己的底部栏", () => {
    expect(bottomTabsHidden("/texts/76/read")).toBe(true);
    expect(bottomTabsHidden("/texts/76/read/")).toBe(true);
    expect(bottomTabsHidden("/chat")).toBe(true);
    expect(bottomTabsHidden("/chat/123")).toBe(true);
  });

  it("其余页面照常显示（经文详情页、辞典、首页、问答分享页、/chatx 这种只是前缀相似的）", () => {
    for (const p of ["/", "/texts/76", "/dictionary", "/read", "/share/qa/abc", "/chatx", "/profile"]) {
      expect(bottomTabsHidden(p)).toBe(false);
    }
  });
});

describe("底部 Tab 的当前格", () => {
  it("首页 / 读经（含经文页、专题）/ 问答分享 / 我的（个人中心与登录页）", () => {
    expect(activeBottomTab("/")).toBe("home");
    expect(activeBottomTab("/read")).toBe("read");
    expect(activeBottomTab("/texts/9")).toBe("read");
    expect(activeBottomTab("/collections/3")).toBe("read");
    expect(activeBottomTab("/share/qa/x")).toBe("chat");
    expect(activeBottomTab("/profile")).toBe("me");
    expect(activeBottomTab("/login")).toBe("me");
  });

  it("不属于四格的板块（辞典、数据源、佛教史）不高亮任何一格", () => {
    expect(activeBottomTab("/dictionary")).toBeNull();
    expect(activeBottomTab("/sources")).toBeNull();
    expect(activeBottomTab("/history")).toBeNull();
  });
});
