/** 加载会话：第一次等 7 秒，超时再试一次时恢复 15 秒——卡住时多一次机会，慢但能下完的照样下完。 */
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
      seen.push({ ...config }); // 存副本：重试时同一个配置对象会被改成 15 秒
      if (seen.length === 1) throw new AxiosError("timeout of 7000ms exceeded", "ECONNABORTED", config);
      return { data: { total: 0, page: 1, size: 50, messages: [] }, status: 200, statusText: "OK", headers: {}, config };
    }) as AxiosAdapter;
    const data = await getChatSessionMessages(42);
    expect(data.total).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen[0].timeout).toBe(7000);
  }, 8000);

  it("再试那次恢复 15 秒：线路持续慢、但 15 秒内能下完的，不会被两次 7 秒都掐断", async () => {
    const seen: InternalAxiosRequestConfig[] = [];
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      seen.push({ ...config });
      if (seen.length === 1) throw new AxiosError("timeout", "ECONNABORTED", config);
      return { data: { total: 0, page: 1, size: 50, messages: [] }, status: 200, statusText: "OK", headers: {}, config };
    }) as AxiosAdapter;
    await getChatSessionMessages(42);
    expect(seen.map((c) => c.timeout)).toEqual([7000, 15000]);
  }, 8000);

  it("先网络断、再超时，仍给超时一次机会（不因前面那次网络重试就提前放弃）", async () => {
    let calls = 0;
    api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
      calls += 1;
      if (calls === 1) throw new AxiosError("Network Error", "ERR_NETWORK", config);
      if (calls === 2) throw new AxiosError("timeout", "ECONNABORTED", config);
      return { data: { total: 0, page: 1, size: 50, messages: [] }, status: 200, statusText: "OK", headers: {}, config };
    }) as AxiosAdapter;
    const data = await getChatSessionMessages(42);
    expect(data.total).toBe(0);
    expect(calls).toBe(3);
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
