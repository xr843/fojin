import { describe, expect, it } from "vitest";
import { bandLabel } from "./historyBands";

// 全屏底部朝代色带：时间轴 0–1949 年
describe("朝代色带写什么（按实际像素宽度）", () => {
  it("宽屏 1600px 色带区：五代十国 53 年约 45px，四个字放不下、写简称「五代」（原来按年数判断，写全名被切成「五代十」）", () => {
    expect(bandLabel("五代十國", 53, 1650, false)).toBe("五代");
  });
  it("更宽时写全名；更窄时连简称都放不下就不写（只留色块）", () => {
    expect(bandLabel("五代十國", 53, 2400, false)).toBe("五代十國");
    expect(bandLabel("五代十國", 53, 500, false)).toBeNull();
  });
  it("长朝代照写全名；没有简称的短朝代放不下就不写", () => {
    expect(bandLabel("唐", 289, 1650, false)).toBe("唐");
    expect(bandLabel("北周", 4, 1650, false)).toBeNull();
  });
  it("还没量到宽度时退回按年数（手机不足 150 年、宽屏不足 30 年不写）", () => {
    expect(bandLabel("五代十國", 53, 0, false)).toBe("五代十國");
    expect(bandLabel("五代十國", 53, 0, true)).toBeNull();
  });
});
