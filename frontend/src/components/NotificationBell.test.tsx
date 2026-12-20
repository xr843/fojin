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
    expect(await screen.findByRole("tooltip")).toHaveTextContent("通知");
  });
});
