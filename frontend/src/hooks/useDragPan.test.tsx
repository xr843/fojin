import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useDragPan } from "./useDragPan";

function Box({ onClick, onPan }: { onClick: () => void; onPan?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDragPan(ref, true, onPan);
  return (
    <div ref={ref} data-testid="box">
      <button type="button" onClick={onClick}>玄奘</button>
    </div>
  );
}

const setup = () => {
  const onClick = vi.fn();
  const onPan = vi.fn();
  render(<Box onClick={onClick} onPan={onPan} />);
  const box = screen.getByTestId("box");
  Object.defineProperty(box, "clientWidth", { value: 800 });
  Object.defineProperty(box, "clientHeight", { value: 400 });
  box.scrollLeft = 300;
  box.scrollTop = 200;
  const bar = screen.getByRole("button", { name: "玄奘" });
  const mouse = { pointerType: "mouse", button: 0, buttons: 1 };
  return { onClick, onPan, box, bar, mouse };
};

describe("useDragPan：按住鼠标拖动长卷", () => {
  it("往左拖 100、往上拖 50：看到更靠右、更靠下的部分；松手补发的 click 不算点击", () => {
    const { onClick, onPan, box, bar, mouse } = setup();
    fireEvent.pointerDown(bar, { ...mouse, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(window, { ...mouse, clientX: 400, clientY: 250 });
    expect([box.scrollLeft, box.scrollTop]).toEqual([400, 250]);
    expect(box).toHaveClass("is-panning");
    fireEvent.pointerUp(window, { ...mouse, buttons: 0, clientX: 400, clientY: 250 });
    fireEvent.click(bar);
    expect(onClick).not.toHaveBeenCalled();
    expect(onPan).toHaveBeenCalledTimes(1);
    expect(box).not.toHaveClass("is-panning");
    fireEvent.click(bar);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("从人物条上起拖：焦点不留在条子上（否则松手按空格会打开这个人）", () => {
    const { bar, mouse } = setup();
    bar.focus();
    fireEvent.pointerDown(bar, { ...mouse, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(window, { ...mouse, clientX: 400, clientY: 300 });
    expect(bar).not.toHaveFocus();
  });

  it("手抖挪了 3 像素仍是点击", () => {
    const { onClick, box, bar, mouse } = setup();
    fireEvent.pointerDown(bar, { ...mouse, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(window, { ...mouse, clientX: 497, clientY: 300 });
    fireEvent.pointerUp(window, { ...mouse, buttons: 0, clientX: 497, clientY: 300 });
    fireEvent.click(bar);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(box.scrollLeft).toBe(300);
  });

  it("在别处松手、click 没来：下一次点击照常有效", async () => {
    const { onClick, bar, mouse } = setup();
    fireEvent.pointerDown(bar, { ...mouse, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(window, { ...mouse, clientX: 400, clientY: 300 });
    fireEvent.pointerUp(window, { ...mouse, buttons: 0 });
    await act(() => new Promise((r) => setTimeout(r, 5)));
    fireEvent.click(bar);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("手指滑动、右键、按在滚动条上：不接管", () => {
    const { box, bar, mouse } = setup();
    for (const down of [
      { ...mouse, pointerType: "touch", clientX: 500, clientY: 300 },
      { ...mouse, button: 2, clientX: 500, clientY: 300 },
      { ...mouse, clientX: 805, clientY: 300 },
      { ...mouse, clientX: 500, clientY: 405 },
    ]) {
      fireEvent.pointerDown(bar, down);
      fireEvent.pointerMove(window, { ...mouse, clientX: 300, clientY: 100 });
      fireEvent.pointerUp(window, { ...mouse, buttons: 0 });
    }
    expect(box.scrollLeft).toBe(300);
  });

  it("拖到浏览器窗口外松手：鼠标回来时不再跟着动", () => {
    const { box, bar, mouse } = setup();
    fireEvent.pointerDown(bar, { ...mouse, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(window, { ...mouse, clientX: 400, clientY: 300 });
    fireEvent.pointerMove(window, { ...mouse, buttons: 0, clientX: 100, clientY: 300 });
    expect(box.scrollLeft).toBe(400);
    expect(box).not.toHaveClass("is-panning");
  });
});
