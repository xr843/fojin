import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import PlayerBar from "./PlayerBar";
import { AudioPlayerContext, type AudioPlayerState } from "./useAudioPlayback";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

function state(overrides: Partial<AudioPlayerState> = {}): AudioPlayerState {
  return {
    track: {
      textId: 9,
      juanNum: 1,
      title: "般若波羅蜜多心經 第1卷",
      audio: {
        text_id: 9,
        juan_num: 1,
        url: "/audio/9/1-a328034b.mp3",
        voice_id: "Chinese (Mandarin)_Lyrical_Voice",
        engine: "minimax",
        duration_ms: 108_035,
        cues: [],
      },
    },
    playing: false,
    cueIndex: -1,
    rate: 1,
    positionMs: 0,
    play: vi.fn(),
    toggle: vi.fn(),
    seek: vi.fn(),
    setRate: vi.fn(),
    stop: vi.fn(),
    ...overrides,
  };
}

const renderWith = (s: AudioPlayerState) =>
  render(
    <AudioPlayerContext.Provider value={s}>
      <PlayerBar />
    </AudioPlayerContext.Provider>,
  );

describe("PlayerBar", () => {
  it("必须显示「AI 合成朗读」标注", () => {
    // 诚信约束：不得让用户以为是法师读诵。这不是样式偏好，是产品底线。
    renderWith(state());
    expect(screen.getByText("reader.audio.synthetic_label")).toBeTruthy();
  });

  it("必须渲染合成声明", () => {
    // 声明必须真实出现在 DOM 里，不能只躺在 JSON 里
    renderWith(state());
    expect(screen.getByLabelText("reader.audio.model_disclaimer")).toBeTruthy();
  });

  it("显示当前曲目标题", () => {
    renderWith(state());
    expect(screen.getByText(/般若波羅蜜多心經 第1卷/)).toBeTruthy();
  });

  it("显示已播时间与总时长", () => {
    renderWith(state({ positionMs: 65_000 }));
    expect(screen.getByText("1:05")).toBeTruthy();
    expect(screen.getByText("1:48")).toBeTruthy(); // 108035ms
  });

  it("无 track 时不渲染任何内容", () => {
    const { container } = renderWith(state({ track: null }));
    expect(container.textContent).toBe("");
  });
});

// 2026-11-29 法师定：读诵先上线、不逐句听审；读者听到读错一键报告，每周汇总给法师只听被报的句子。
// 游客也要能报（读诵听众多是游客），所以走统计事件，不走要登录的反馈表单。
describe("PlayerBar「读音有误」", () => {
  it("一键记下 经号 · 卷 · 当前第几句 · 第几秒，并就地确认", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const track = vi.fn();
    (globalThis as unknown as { umami: { track: typeof track } }).umami = { track };
    renderWith(state({ cueIndex: 41, positionMs: 312_400 }));
    fireEvent.click(screen.getByRole("button", { name: "reader.audio.misread" }));
    expect(track).toHaveBeenCalledWith("audio_misread", { text_id: 9, juan_num: 1, cue: 41, sec: 312 });
    expect(screen.getByText("reader.audio.misread_thanks")).toBeTruthy();
    delete (globalThis as unknown as { umami?: unknown }).umami;
  });

  it("同一句连点只记一次", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const track = vi.fn();
    (globalThis as unknown as { umami: { track: typeof track } }).umami = { track };
    renderWith(state({ cueIndex: 5, positionMs: 30_000 }));
    const btn = screen.getByRole("button", { name: "reader.audio.misread" });
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(track).toHaveBeenCalledTimes(1);
    delete (globalThis as unknown as { umami?: unknown }).umami;
  });
});
