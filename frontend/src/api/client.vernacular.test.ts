import { afterEach, describe, expect, it, vi } from "vitest";
import { api, getVernacular } from "./client";

const RESP = { translation: "白话", uncertain: false, model: "m", prompt_version: "v1", cached: false };
const base = { text_id: 7, sentence: "句。", before: "前", after: "後" };

afterEach(() => vi.restoreAllMocks());

describe("getVernacular", () => {
  it("划选（默认）：请求体与改动前相同，不带 mode、不带查询参数", async () => {
    const spy = vi.spyOn(api, "post").mockResolvedValueOnce({ data: RESP });
    await getVernacular(base);
    expect(spy).toHaveBeenCalledWith("/reader/vernacular", base, { timeout: 45000 });
  });

  it("逐段：体里带 mode，同时带 ?mode=paragraph 让限流中间件分档", async () => {
    const spy = vi.spyOn(api, "post").mockResolvedValueOnce({ data: RESP });
    await getVernacular({ ...base, mode: "paragraph" });
    expect(spy).toHaveBeenCalledWith(
      "/reader/vernacular",
      { ...base, mode: "paragraph" },
      { timeout: 45000, params: { mode: "paragraph" } },
    );
  });
});
