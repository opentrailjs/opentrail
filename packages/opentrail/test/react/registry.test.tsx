// The shadcn/ui components in registry/, which apps copy into their own code.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityFeed } from "../../registry/activity-feed";
import { defineActions, memoryAdapter, opentrail } from "../../src/index";
import { createOpentrailClient } from "../../src/react";

afterEach(cleanup);

const actions = defineActions({ "invoice.created": { target: "invoice" }, "invoice.paid": { target: "invoice" } });
const abebe = { type: "user" as const, id: "u_abebe", name: "Abebe" };
const invoice = { type: "invoice" as const, id: "inv_1", name: "INV-1" };

function setup() {
  const audit = opentrail({
    database: memoryAdapter(),
    actions,
    logger: { warn: vi.fn() },
    authorize: () => ({ all: true }),
  });
  const client = createOpentrailClient<typeof audit>({
    baseURL: "https://app.example/api/audit",
    fetch: ((url: string) => audit.handler(new Request(url))) as unknown as typeof fetch,
  });
  return { audit, client };
}

describe("registry ActivityFeed", () => {
  it("keeps the time since each event true as time passes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { audit, client } = setup();
      await audit.log({ action: "invoice.created", actor: abebe, target: invoice });
      render(<ActivityFeed client={client} />);
      const [item] = await screen.findAllByRole("listitem");
      expect(item?.querySelector("time")?.textContent).toBe("just now");
      // Let the clock's effect start before the time moves.
      await act(async () => {});
      act(() => {
        vi.advanceTimersByTime(2 * 60_000);
      });
      expect(item?.querySelector("time")?.textContent).toBe("2 minutes ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says in words that an event failed, not only by colour", async () => {
    const { audit, client } = setup();
    await audit.log({ action: "invoice.created", actor: abebe, target: invoice });
    await audit.log({ action: "invoice.paid", actor: abebe, target: invoice, outcome: "failure" });
    render(<ActivityFeed client={client} />);
    const [failed, created] = await screen.findAllByRole("listitem");
    expect(failed?.textContent).toContain("Failed");
    expect(created?.textContent).not.toContain("Failed");
    // The coloured dots are decoration.
    for (const item of [failed, created]) {
      expect(item?.querySelector("span.rounded-full")?.getAttribute("aria-hidden")).toBe("true");
    }
  });
});
