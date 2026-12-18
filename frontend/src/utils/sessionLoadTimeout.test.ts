/** 加载会话：单次等 7 秒、超时再试一次——最坏约 14.6 秒，不比原来的 15 秒长；大陆线路卡住时多一次机会。 */
import { afterEach, describe, expect, it } from "vitest";
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import { api, getChatSessionMessages } from "../api/client";

const original = api.defaults.adapter;
afterEach(() => {
  api.defaults.adapter = original;
});

describe("加载会话的等待与重试", () => {
  it("第一次超时、第二次成功 → 读者拿到会话；单次只等 7 秒", async () => {
    const seen: InternalAxiosRequestConfig[] = [];
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      seen.push(config);
      if (seen.length === 1) throw new AxiosError("timeout of 7000ms exceeded", "ECONNABORTED", config);
      return { data: { total: 0, page: 1, size: 50, messages: [] }, status: 200, statusText: "OK", headers: {}, config };
    }) as AxiosAdapter;
    const data = await getChatSessionMessages(42);
    expect(data.total).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen[0].timeout).toBe(7000);
  }, 8000);

  it("连续两次超时就放弃，不再拖", async () => {
    let calls = 0;
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      calls += 1;
      throw new AxiosError("timeout", "ECONNABORTED", config);
    }) as AxiosAdapter;
    await expect(getChatSessionMessages(42)).rejects.toBeTruthy();
    expect(calls).toBe(2);
  }, 8000);
});
