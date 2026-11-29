import { describe, expect, it } from "vite-plus/test";
import { kimiCodeLimits } from "./kimiCodeQuota.ts";

const checkedAt = "2026-11-28T00:00:00.000Z";

describe("Kimi Code subscription limits", () => {
  it("preserves unused windows and converts Kimi's fractional usage and reset times", () => {
    const usages = {
      limit5h: { usedRatio: 0 },
      limit7d: { usedRatio: 0.1375, resetAt: "2026-11-30T12:10:43+08:00" },
      monthTotal: { usedRatio: 0.4 },
      monthCode: { usedRatio: 0.15 },
    };
    expect(kimiCodeLimits({ kind: "ok", quota: { usages } }, checkedAt).windows).toEqual([
      { id: "limit5h", kind: "session", label: "5-hour", usedPercent: 0, windowDurationMins: 300 },
      {
        id: "limit7d",
        kind: "weekly",
        label: "Weekly",
        usedPercent: expect.closeTo(13.75, 10),
        resetsAt: "2026-11-30T04:10:43.000Z",
        windowDurationMins: 10_080,
      },
      { id: "monthTotal", kind: "monthly", label: "Monthly", usedPercent: 40 },
    ]);
  });

  it("keeps an empty report distinct from an expired login or a temporary service failure", () => {
    expect(kimiCodeLimits({ kind: "ok", quota: { usages: {} } }, checkedAt).windows).toEqual([]);
    expect(
      kimiCodeLimits({ kind: "error", status: 401, message: "unauthorized" }, checkedAt).unavailable
        ?.reason,
    ).toBe("unsupported");
    expect(
      kimiCodeLimits(
        { kind: "error", message: 'No token for "kimi-code". Run /login to authenticate.' },
        checkedAt,
      ).unavailable?.reason,
    ).toBe("unsupported");
    expect(
      kimiCodeLimits({ kind: "error", status: 503, message: "unavailable" }, checkedAt).unavailable
        ?.reason,
    ).toBe("probeFailed");
  });
});
