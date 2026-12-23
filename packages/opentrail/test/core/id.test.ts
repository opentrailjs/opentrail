import { describe, expect, it } from "vitest";
import { generateId, idTimestamp, isEventId, maxIdAt, minIdAt } from "../../src/id";

describe("generateId", () => {
  it("makes valid UUIDv7 ids", () => {
    const { id } = generateId();
    expect(isEventId(id)).toBe(true);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("stores the timestamp in the id", () => {
    const { id, ms } = generateId(Date.now() + 5_000);
    expect(idTimestamp(id)).toBe(ms);
  });

  it("sorts in creation order, even within one millisecond", () => {
    const ids = Array.from({ length: 10_000 }, () => generateId().id);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("doesn't go back in time when the clock is set back a little, as NTP does", () => {
    const now = Date.now() + 100_000;
    const a = generateId(now);
    const b = generateId(now - 5_000);
    expect(b.id > a.id).toBe(true);
    expect(b.ms).toBeGreaterThanOrEqual(a.ms);
  });

  it("follows a clock that was an hour ahead and is put right", () => {
    const now = Date.now() + 200_000;
    generateId(now + 3_600_000);
    expect(generateId(now).ms).toBe(now);
    expect(generateId(now + 1).ms).toBe(now + 1);
  });

  it("rejects ids that are not UUIDv7", () => {
    expect(isEventId("not-an-id")).toBe(false);
    expect(isEventId(crypto.randomUUID())).toBe(false);
  });
});

describe("minIdAt and maxIdAt", () => {
  it("stay in order for dates an id has no room for, such as the last one a Date can hold", () => {
    const { id } = generateId();
    for (const ms of [2 ** 48 - 1, 2 ** 48, 8.64e15]) {
      expect(minIdAt(ms) > id).toBe(true);
      expect(isEventId(minIdAt(ms))).toBe(true);
    }
    expect(maxIdAt(-1) < id).toBe(true);
  });
});
