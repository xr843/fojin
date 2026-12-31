import { test, expect } from "@playwright/test";

test.describe("首页", () => {
  test("页面加载并显示搜索栏", async ({ page }) => {
    await page.goto("/");

    // 搜索输入框应可见
    const searchInput = page.locator(".search-combo-input");
    await expect(searchInput).toBeVisible();

    // 搜索按钮应可见
    const searchBtn = page.locator(".search-combo-btn");
    await expect(searchBtn).toBeVisible();
  });

  test("页面包含功能卡片", async ({ page }) => {
    await page.goto("/");

    // 五张功能卡：AI 问答、读经、佛学辞典、数据源、佛教史长卷
    const featureCards = page.locator(".home-feature-card");
    await expect(featureCards).toHaveCount(5);
  });

  test("底部说明里写着收录数", async ({ page }) => {
    await page.goto("/");

    // 2026-12-31 起首屏中间不再有三个统计数字，收录数并进最下面那一行
    await expect(page.locator(".home-trust")).toContainText(/\d[\d,]* 部典籍/);
  });

  test("导航栏显示站点标题", async ({ page }) => {
    await page.goto("/");

    // 页面上「佛津」不止一处（主标题、页脚），限定到顶栏
    await expect(page.locator(".header-logo")).toHaveText("佛津");
  });

  test("点击功能卡片可导航", async ({ page }) => {
    await page.goto("/");

    // 点击第一个功能卡片（AI 问答）应导航到 /chat
    const firstCard = page.locator(".home-feature-card").first();
    await firstCard.click();

    await expect(page).toHaveURL(/\/chat/);
  });
});
