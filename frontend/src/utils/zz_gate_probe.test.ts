import { it, expect } from "vitest";
// 临时：验证测试失败时汇总项「Frontend build」会变红，验完即删
it("gate probe", () => expect(1).toBe(2));
