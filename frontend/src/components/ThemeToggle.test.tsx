import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import ThemeToggle from "./ThemeToggle";
import { useThemeStore } from "../stores/themeStore";

describe("ThemeToggle", () => {
  beforeEach(() => {
    localStorage.clear();
    useThemeStore.setState({ mode: "system" });
  });

  it("顶栏只占一个按钮（原先浅 / 深 / 跟随三个图标常驻，每个只有 28×20，手机上难点）；点开选深色", async () => {
    render(<ThemeToggle />);
    const btns = screen.getAllByRole("button");
    expect(btns).toHaveLength(1);
    expect(btns[0]).toHaveAccessibleName(/跟随系统/);
    expect(btns[0]).toHaveClass("header-hit");
    fireEvent.click(btns[0]);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["浅色", "深色", "跟随系统"]);
    fireEvent.click(within(menu).getByText("深色"));
    expect(useThemeStore.getState().mode).toBe("dark");
  });

  it("按钮的图标和名字跟着当前模式变", () => {
    useThemeStore.setState({ mode: "dark" });
    render(<ThemeToggle />);
    expect(screen.getByRole("button")).toHaveAccessibleName(/深色/);
  });
});
