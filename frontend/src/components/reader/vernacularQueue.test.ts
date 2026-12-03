import { beforeEach, describe, expect, it } from "vitest";
import { __resetVernacularQueue, __runningCount, CancelledError, MAX_CONCURRENT, schedule } from "./vernacularQueue";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => __resetVernacularQueue());

describe("vernacularQueue", () => {
  it("同时在飞 ≤ 2，完成一个才放下一个", async () => {
    expect(MAX_CONCURRENT).toBe(2);
    const ds = [deferred<number>(), deferred<number>(), deferred<number>()];
    let started = 0;
    const handles = ds.map((d) => schedule(() => { started++; return d.promise; }));
    expect(started).toBe(2);
    expect(__runningCount()).toBe(2);
    ds[0].resolve(1);
    await flush();
    expect(started).toBe(3);
    ds[1].resolve(2);
    ds[2].resolve(3);
    expect(await Promise.all(handles.map((h) => h.promise))).toEqual([1, 2, 3]);
    await flush();
    expect(__runningCount()).toBe(0);
  });

  it("cancel 撤掉排队中的任务（不发请求），对已发出的无效", async () => {
    const a = deferred<number>();
    const b = deferred<number>();
    let thirdStarted = false;
    const h1 = schedule(() => a.promise);
    schedule(() => b.promise);
    const h3 = schedule(() => { thirdStarted = true; return Promise.resolve(3); });
    h3.cancel();
    await expect(h3.promise).rejects.toBeInstanceOf(CancelledError);
    h1.cancel(); // 已在飞：不撤
    a.resolve(1);
    expect(await h1.promise).toBe(1);
    b.resolve(2);
    await flush();
    expect(thirdStarted).toBe(false);
  });

  it("run 同步抛错也释放名额", async () => {
    const h = schedule(() => { throw new Error("boom"); });
    await expect(h.promise).rejects.toThrow("boom");
    await flush();
    expect(__runningCount()).toBe(0);
  });
});
