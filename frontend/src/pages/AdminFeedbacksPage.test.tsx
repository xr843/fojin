import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter } from "react-router";

vi.mock("../api/client", () => ({
  getAdminFeedbacks: vi.fn(),
  updateFeedbackStatus: vi.fn().mockResolvedValue(undefined),
  replyFeedback: vi.fn(),
  createAdminResetLink: vi.fn(),
}));

import { getAdminFeedbacks, createAdminResetLink } from "../api/client";
import AdminFeedbacksPage from "./AdminFeedbacksPage";

const base = { status: "pending", admin_reply: null, replied_at: null, created_at: "2026-11-30T00:00:00Z" };
const items = [
  { ...base, id: 1, user_id: 11, username: "lotus", content: "【找回密码申请】按邮箱匹配到账号「lotus」。", contact: "Lotus@Example.com" },
  { ...base, id: 2, user_id: 12, username: "bodhitree", content: "【找回密码申请】按用户名匹配到账号「bodhitree」。", contact: "someone-else@example.com" },
  { ...base, id: 3, user_id: 13, username: "samana", content: "网站很好用", contact: null },
];

function renderPage() {
  return render(
    <HelmetProvider>
      <MemoryRouter>
        <AdminFeedbacksPage />
      </MemoryRouter>
    </HelmetProvider>,
  );
}

// 2026-11-30：管理员在「用户反馈」里找不到「用户管理」入口，找回密码申请要另开页面搜账号。
describe("用户反馈：找回密码申请就地生成重置链接", () => {
  beforeEach(() => {
    vi.mocked(getAdminFeedbacks).mockResolvedValue({ items, total: 3, page: 1, size: 20 } as never);
  });

  it("只有找回密码申请那几行有「生成重置链接」", async () => {
    renderPage();
    await screen.findByText("网站很好用");
    expect(screen.getAllByRole("button", { name: "生成重置链接" })).toHaveLength(2);
  });

  it("联系方式 = 注册邮箱：给链接、给「用邮件发送」（mailto 收件人是注册邮箱、正文带链接）", async () => {
    vi.mocked(createAdminResetLink).mockResolvedValue({
      url: "https://fojin.app/reset-password#token=abc", expires_in: 86400, username: "lotus", email: "lotus@example.com", email_verified: false,
    });
    renderPage();
    const row = (await screen.findByText("lotus")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "生成重置链接" }));
    fireEvent.click(await screen.findByRole("button", { name: /确\s*定|OK/ }));
    await waitFor(() => expect(createAdminResetLink).toHaveBeenCalledWith(11));
    const send = await screen.findByRole("link", { name: "用邮件程序发送" });
    const href = decodeURIComponent(send.getAttribute("href")!);
    expect(href.startsWith("mailto:lotus@example.com?")).toBe(true);
    expect(href).toContain("https://fojin.app/reset-password#token=abc");
  });

  it("联系方式 ≠ 注册邮箱：只给警告，不给「用邮件发送」", async () => {
    vi.mocked(createAdminResetLink).mockResolvedValue({
      url: "https://fojin.app/reset-password#token=def", expires_in: 86400, username: "bodhitree", email: "bodhi@example.com", email_verified: false,
    });
    renderPage();
    const row = (await screen.findByText("bodhitree")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "生成重置链接" }));
    fireEvent.click(await screen.findByRole("button", { name: /确\s*定|OK/ }));
    await screen.findByText(/与注册邮箱不一致/);
    expect(screen.queryByRole("link", { name: "用邮件程序发送" })).toBeNull();
    expect(screen.queryByRole("button", { name: /复制整封邮件/ })).toBeNull();
  });
});

// 2026-11-30 管理员实测：电脑没装桌面邮件程序，mailto 点了没反应——复制整封邮件到网页邮箱粘贴
it("「复制整封邮件」把收件人、标题、带链接的正文一起放进剪贴板", async () => {
  vi.mocked(getAdminFeedbacks).mockResolvedValue({ items, total: 3, page: 1, size: 20 } as never);
  vi.mocked(createAdminResetLink).mockResolvedValue({
    url: "https://fojin.app/reset-password#token=xyz", expires_in: 86400, username: "lotus", email: "lotus@example.com", email_verified: false,
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  renderPage();
  const row = (await screen.findByText("lotus")).closest("tr") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "生成重置链接" }));
  fireEvent.click(await screen.findByRole("button", { name: /确\s*定|OK/ }));
  fireEvent.click(await screen.findByRole("button", { name: /复制整封邮件/ }));
  await waitFor(() => expect(writeText).toHaveBeenCalled());
  const text = writeText.mock.calls[0][0] as string;
  expect(text).toContain("收件人：lotus@example.com");
  expect(text).toContain("标题：佛津：找回密码");
  expect(text).toContain("https://fojin.app/reset-password#token=xyz");
});
