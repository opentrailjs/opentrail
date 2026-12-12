import { describe, expect, it } from "vitest";
import { generateId, idTimestamp, isEventId } from "../../src/id";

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

  it("never goes back in time when the clock does", () => {
    const a = generateId(Date.now() + 60_000);
    const b = generateId(Date.now());
    expect(b.id > a.id).toBe(true);
    expect(b.ms).toBeGreaterThanOrEqual(a.ms);
  });

  it("rejects ids that are not UUIDv7", () => {
    expect(isEventId("not-an-id")).toBe(false);
    expect(isEventId(crypto.randomUUID())).toBe(false);
  });
});
