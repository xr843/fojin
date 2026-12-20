import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import NotificationBell from "./NotificationBell";
import { useAuthStore } from "../stores/authStore";

vi.mock("../api/client", () => ({
  getNotifications: vi.fn().mockResolvedValue({ items: [] }),
  getUnreadNotificationCount: vi.fn().mockResolvedValue(0),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
}));

describe("NotificationBell", () => {
  it("鼠标悬停显示「通知」，说明这个铃铛是做什么的", async () => {
    useAuthStore.setState({ user: { id: 1, username: "u" } as never });
    render(
      <MemoryRouter>
        <NotificationBell />
      </MemoryRouter>,
    );
    fireEvent.mouseEnter(screen.getByRole("button"));
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("通知");
    // 与旁边语言、深浅色按钮弹出的菜单同一种底色与文字色（antd 提示默认是黑底），不带小箭头
    const box = tip.closest(".ant-tooltip") as HTMLElement;
    expect(box).toHaveClass("header-hover-tip");
    expect(box.querySelector(".ant-tooltip-arrow")).toBeNull();
  });
});
