/** 复制按钮：有行首就带上；剪贴板不支持延后写入时退回普通写法；失败不报「已复制」。 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { message } from "antd";
import type { ChatMessageItem } from "../api/client";
import MessageActions from "./MessageActions";

const m = { id: 1, role: "assistant", content: "原文", sources: null, created_at: "" } as unknown as ChatMessageItem;
const noop = () => {};
const writeText = vi.fn(async (_t: string) => {});

function show(resolveCopyText?: () => Promise<string>) {
  render(
    <MessageActions m={m} copyText="原文" resolveCopyText={resolveCopyText} isLast failed={false} sending={false}
      loggedIn={false} onShare={noop} onRetry={noop} onRegenerate={noop} onFeedback={noop} />,
  );
  return screen.getByRole("button", { name: "复制" });
}

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(() => vi.unstubAllGlobals());

describe("复制回答", () => {
  it("没有可加的行首：照旧立即复制", () => {
    fireEvent.click(show());
    expect(writeText).toHaveBeenCalledWith("原文");
  });

  it("有行首：复制带行首的文字", async () => {
    fireEvent.click(show(async () => "原文(CBETA T01)"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("原文(CBETA T01)"));
  });

  it("支持延后写入的浏览器：点击当下就交给剪贴板，不等查询（Safari 等待后会拒绝写入）", async () => {
    const write = vi.fn(async (_items: unknown[]) => {});
    vi.stubGlobal("ClipboardItem", class { constructor(public data: Record<string, Promise<Blob>>) {} });
    Object.defineProperty(navigator, "clipboard", { value: { writeText, write }, configurable: true });
    fireEvent.click(show(() => new Promise(() => {})));
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("延后写入被拒绝：退回普通写法", async () => {
    vi.stubGlobal("ClipboardItem", class { constructor(public data: unknown) {} });
    const write = vi.fn(async () => { throw new Error("no"); });
    Object.defineProperty(navigator, "clipboard", { value: { writeText, write }, configurable: true });
    fireEvent.click(show(async () => "带行首"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("带行首"));
  });

  it("写入失败：不显示「已复制」", async () => {
    const ok = vi.spyOn(message, "success");
    writeText.mockRejectedValue(new Error("denied"));
    fireEvent.click(show(async () => "x"));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(ok).not.toHaveBeenCalled();
  });
});
