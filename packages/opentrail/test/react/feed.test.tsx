import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Authorize, defineActions, memoryAdapter, opentrail } from "../../src/index";
import {
  ActivityFeed,
  ChangeList,
  createOpentrailClient,
  feedSearchParams,
  groupByTrace,
  OpentrailClientError,
  RelativeTime,
  useActivity,
} from "../../src/react";

afterEach(cleanup);

const actions = defineActions({
  "invoice.created": { target: "invoice" },
  "invoice.updated": { target: "invoice" },
  "invoice.sent": { target: "invoice", message: "{actor} sent invoice {target}" },
});

const abebe = { type: "user" as const, id: "u_abebe", name: "Abebe" };

function setup(authorize: Authorize | null = () => ({ all: true })) {
  const audit = opentrail({
    database: memoryAdapter(),
    actions,
    logger: { warn: vi.fn() },
    ...(authorize ? { authorize } : {}),
  });
  const handler = vi.fn((url: string, init?: RequestInit) =>
    // The test DOM has its own AbortSignal, which Node's Request refuses, so it stays out.
    audit.handler(new Request(url, { method: init?.method ?? "GET", headers: init?.headers ?? {} })),
  );
  const client = createOpentrailClient<typeof audit>({
    baseURL: "https://app.example/api/audit/",
    fetch: handler as unknown as typeof fetch,
  });
  return { audit, client, handler };
}

const invoice = { type: "invoice" as const, id: "inv_1", name: "INV-1" };

describe("RelativeTime", () => {
  it("says how long ago, from the time given or a clock that ticks each minute", () => {
    const date = new Date("2026-01-01T10:00:00Z");
    render(<RelativeTime date={date} now={new Date("2026-01-01T10:05:00Z")} className="when" />);
    const time = screen.getByText("5 minutes ago");
    expect(time.tagName).toBe("TIME");
    expect(time.getAttribute("datetime")).toBe("2026-01-01T10:00:00.000Z");
    expect(time.getAttribute("data-opentrail")).toBe("time");
    expect(time.className).toBe("when");
  });

  it("adds the full date on hover once in the browser, so hydration matches the server's HTML", async () => {
    const date = new Date("2026-01-01T10:00:00Z");
    const now = new Date("2026-01-01T10:05:00Z");
    const zone = process.env.TZ;
    // The server writes in its own time zone; the reader is somewhere else.
    process.env.TZ = "UTC";
    const html = renderToString(<RelativeTime date={date} now={now} />);
    process.env.TZ = "America/New_York";
    try {
      expect(html).not.toContain("title=");
      const container = document.createElement("div");
      container.innerHTML = html;
      document.body.append(container);
      const mismatches: unknown[] = [];
      // React reports an attribute that differs from the server's HTML on the console, not as an error.
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const root = await act(async () =>
        hydrateRoot(container, <RelativeTime date={date} now={now} />, {
          onRecoverableError: (error) => mismatches.push(error),
        }),
      );
      const calls = [...logged.mock.calls];
      logged.mockRestore();
      expect(mismatches).toEqual([]);
      expect(calls).toEqual([]);
      expect(container.querySelector("time")?.getAttribute("title")).toBe(date.toLocaleString());
      act(() => root.unmount());
      container.remove();
    } finally {
      process.env.TZ = zone;
      vi.restoreAllMocks();
    }
  });
});

describe("RelativeTime on a page the server made a while ago", () => {
  it("is right once in the browser, as on a page a CDN kept", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const container = document.createElement("div");
    document.body.append(container);
    try {
      const date = new Date("2026-01-01T10:00:00Z");
      vi.setSystemTime(date);
      container.innerHTML = renderToString(<RelativeTime date={date} />);
      expect(container.textContent).toBe("just now");
      vi.setSystemTime(new Date("2026-01-01T13:00:00Z"));
      const root = await act(async () => hydrateRoot(container, <RelativeTime date={date} />));
      expect(container.textContent).toBe("3 hours ago");
      expect(container.querySelectorAll("time")).toHaveLength(1);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
      container.remove();
    }
  });
});

describe("ActivityFeed", () => {
  it("renders the feed as sentences, newest first", async () => {
    const { audit, client } = setup();
    await audit.log({ action: "invoice.created", actor: abebe, target: invoice });
    await audit.log({
      action: "invoice.updated",
      actor: abebe,
      target: invoice,
      changes: { price: { before: 100, after: 120 } },
    });
    await audit.log({ action: "invoice.sent", actor: abebe, target: invoice });

    render(<ActivityFeed client={client} />);
    const items = await screen.findAllByRole("listitem");
    expect(items.map((li) => li.querySelector("[data-opentrail=message]")?.textContent)).toEqual([
      "Abebe sent invoice INV-1",
      "Abebe changed price on invoice INV-1 from 100 to 120",
      "Abebe created invoice INV-1",
    ]);
    expect(items[0]?.querySelector("time")?.getAttribute("datetime")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("leaves the record out of each sentence when the feed is for one record", async () => {
    const { audit, client, handler } = setup();
    await audit.log({
      action: "invoice.updated",
      actor: abebe,
      target: invoice,
      changes: { price: { before: 100, after: 120 } },
    });
    await audit.log({ action: "invoice.created", actor: abebe, target: { type: "invoice", id: "inv_2" } });

    render(<ActivityFeed client={client} target={{ type: "invoice", id: "inv_1" }} />);
    expect(await screen.findByText("price")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toContain("Abebe changed price from 100 to 120");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(handler.mock.calls[0]?.[0]).toBe("https://app.example/api/audit/feed?targetType=invoice&targetId=inv_1");
  });

  it("shows the empty state", async () => {
    const { client } = setup();
    render(<ActivityFeed client={client} empty="Nothing here" />);
    expect(await screen.findByText("Nothing here")).toBeTruthy();
  });

  it("shows nothing but an error until the app passes authorize", async () => {
    const { audit, client } = setup(null);
    await audit.log({ action: "invoice.created", actor: abebe, target: invoice });
    render(<ActivityFeed client={client} />);
    expect((await screen.findByRole("alert")).textContent).toBe("You don't have access to this activity.");
    expect(screen.queryByText(/created/)).toBeNull();
  });

  it("loads older events with the cursor", async () => {
    const { audit, client } = setup();
    for (let i = 1; i <= 5; i++)
      await audit.log({
        action: "invoice.created",
        actor: abebe,
        target: { type: "invoice", id: String(i), name: `INV-${i}` },
      });

    render(<ActivityFeed client={client} limit={2} />);
    await screen.findByText("INV-5");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("INV-3");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("INV-1");
    expect(
      screen.getAllByRole("listitem").map((li) => li.querySelector("[data-opentrail=target]")?.textContent),
    ).toEqual(["INV-5", "INV-4", "INV-3", "INV-2", "INV-1"]);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("lists every changed field, and shows hidden values as hidden", async () => {
    const { audit, client } = setup();
    await audit.log({
      action: "invoice.updated",
      actor: abebe,
      target: invoice,
      changes: { status: { before: "draft", after: "sent" }, apiKey: { before: "sk_old", after: "sk_new" } },
    });
    render(<ActivityFeed client={client} />);
    await screen.findByText("Abebe");
    const changes = screen.getAllByRole("listitem").filter((li) => li.dataset.opentrail === "change");
    expect(changes.map((li) => li.textContent)).toEqual(["status: draft → sent", "api key: hidden → hidden"]);
  });

  it("takes the app's own wording per action", async () => {
    const { audit, client } = setup();
    await audit.log({ action: "invoice.sent", actor: abebe, target: invoice });
    render(
      <ActivityFeed
        client={client}
        messages={{
          "invoice.sent": (_e, { actor, target }) => <a href="/invoices/inv_1">{`${actor} mailed ${target}`}</a>,
        }}
      />,
    );
    expect((await screen.findByRole("link")).textContent).toBe("Abebe mailed INV-1");
  });
});

describe("trace view", () => {
  const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
  const worker = { type: "system" as const, id: "billing-worker", name: "Billing worker" };

  async function story(audit: ReturnType<typeof setup>["audit"]) {
    await audit.log({
      action: "invoice.created",
      actor: abebe,
      target: { type: "invoice", id: "inv_0", name: "INV-0" },
    });
    await audit.withContext({ traceId: TRACE }, async () => {
      await audit.log({
        action: "invoice.updated",
        actor: abebe,
        target: invoice,
        changes: { status: { before: "draft", after: "paid" } },
      });
      await audit.log({ action: "invoice.sent", actor: worker, target: invoice });
    });
    await audit.log({
      action: "invoice.created",
      actor: abebe,
      target: { type: "invoice", id: "inv_2", name: "INV-2" },
    });
  }

  it("groups one trace into one entry that reads oldest first", async () => {
    const { audit, client } = setup();
    await story(audit);
    const { container } = render(<ActivityFeed client={client} />);
    await screen.findByText("2 steps of one action");
    const list = container.querySelector("[data-opentrail=list]") as HTMLElement;
    const top = [...list.children].map((li) => li.getAttribute("data-opentrail"));
    expect(top).toEqual(["item", "trace", "item"]);
    const trace = list.querySelector("[data-opentrail=trace]") as HTMLElement;
    expect(trace.getAttribute("data-trace-id")).toBe(TRACE);
    expect([...trace.querySelectorAll("[data-opentrail=message]")].map((m) => m.textContent)).toEqual([
      "Abebe changed status on invoice INV-1 from draft to paid",
      "Billing worker sent invoice INV-1",
    ]);
  });

  it("can show every event on its own, and take its own label", async () => {
    const { audit, client } = setup();
    await story(audit);
    const { container, unmount } = render(<ActivityFeed client={client} groupTraces={false} />);
    await waitFor(() => expect(container.querySelectorAll("[data-opentrail=item]")).toHaveLength(4));
    expect(container.querySelector("[data-opentrail=trace]")).toBeNull();
    unmount();
    render(<ActivityFeed client={client} traceLabel={(events) => `Paid in ${events.length} steps`} />);
    expect(await screen.findByText("Paid in 2 steps")).toBeTruthy();
  });

  it("reads one trace with traceId", async () => {
    const { audit, client, handler } = setup();
    await story(audit);
    render(<ActivityFeed client={client} traceId={TRACE} />);
    await screen.findByText("2 steps of one action");
    expect(handler.mock.calls[0]?.[0]).toContain(`traceId=${TRACE}`);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("groupByTrace keeps lone events in place and joins a trace split by paging", () => {
    const at = (ms: number) => new Date(1_700_000_000_000 + ms);
    const ev = (id: string, ms: number, traceId?: string) => ({
      id,
      occurredAt: at(ms),
      action: "invoice.updated",
      outcome: "success" as const,
      actor: abebe,
      schemaVersion: 1 as const,
      ...(traceId ? { context: { traceId } } : {}),
    });
    // Newest first, as the feed holds them: "c" and "a" share a trace with a lone event between.
    const groups = groupByTrace([ev("d", 4), ev("c", 3, "t1"), ev("b", 2), ev("a", 1, "t1")]);
    expect(groups.map((g) => g.events.map((e) => e.id))).toEqual([["d"], ["a", "c"], ["b"]]);
    expect(groups[1]?.traceId).toBe("t1");
    expect(groups[1]?.latestAt).toEqual(at(3));
    expect(groups[0]?.traceId).toBeUndefined();
  });

  it("sends traceId in the query string", () => {
    expect(feedSearchParams({ traceId: TRACE }).get("traceId")).toBe(TRACE);
  });
});

describe("ChangeList", () => {
  it("renders nothing for no changes", () => {
    const { container } = render(<ChangeList changes={{}} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("useActivity", () => {
  it("adds new events to the top on refresh", async () => {
    const { audit, client } = setup();
    await audit.log({ action: "invoice.created", actor: abebe, target: invoice });
    const { result } = renderHook(() => useActivity({ client }));
    await waitFor(() => expect(result.current.status).toBe("success"));
    expect(result.current.events).toHaveLength(1);
    expect(result.current.events[0]?.occurredAt).toBeInstanceOf(Date);

    await audit.log({ action: "invoice.sent", actor: abebe, target: invoice });
    await act(() => result.current.refresh());
    expect(result.current.events.map((e) => e.action)).toEqual(["invoice.sent", "invoice.created"]);
    expect(result.current.actions["invoice.sent"]?.message).toBe("{actor} sent invoice {target}");
  });

  describe("while the next page loads", () => {
    /** A client whose pages past the first wait until `release()`, over events numbered newest first. */
    function slowPages(numbers: number[]) {
      const at = Date.UTC(2026, 0, 1);
      const state = { numbers };
      let release = () => {};
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const event = (n: number) => ({
        id: `019b0000-0000-7000-8000-${String(n).padStart(12, "0")}`,
        occurredAt: new Date(at + n * 1000).toISOString(),
        action: "invoice.updated",
        outcome: "success",
        actor: abebe,
        schemaVersion: 1,
      });
      const fetch = async (url: string) => {
        const { searchParams } = new URL(url);
        const cursor = searchParams.get("cursor");
        if (cursor) await waiting;
        const rest = state.numbers.filter((n) => !cursor || n < Number(cursor));
        const page = rest.slice(0, 3);
        const more = rest.length > 3 ? { nextCursor: String(page[2]) } : {};
        return Response.json({ events: page.map(event), actions: {}, ...more });
      };
      const client = createOpentrailClient({ baseURL: "https://app.example/api/audit", fetch: fetch as never });
      return { client, state, release: () => release() };
    }
    const shown = (events: { id: string }[]) => events.map((e) => Number(e.id.slice(-12)));

    it("can load more again after the filters change", async () => {
      const { client, release } = slowPages([9, 8, 7, 6, 5, 4, 3, 2, 1]);
      const { result, rerender } = renderHook(({ id }) => useActivity({ client, target: { type: "invoice", id } }), {
        initialProps: { id: "a" },
      });
      await waitFor(() => expect(result.current.status).toBe("success"));
      act(() => void result.current.loadMore());
      expect(result.current.loadingMore).toBe(true);
      rerender({ id: "b" });
      await waitFor(() => expect(result.current.status).toBe("success"));
      expect(result.current.loadingMore).toBe(false);
      await act(async () => release());
      // The page asked for with the old filters isn't added to the new list.
      expect(shown(result.current.events)).toEqual([9, 8, 7]);
      await act(() => result.current.loadMore());
      expect(shown(result.current.events)).toEqual([9, 8, 7, 6, 5, 4]);
    });

    it("leaves no gap when a refresh starts the list again", async () => {
      const { client, state, release } = slowPages([6, 5, 4, 3, 2, 1]);
      const { result } = renderHook(() => useActivity({ client }));
      await waitFor(() => expect(result.current.events).toHaveLength(3));
      act(() => void result.current.loadMore());
      // More new events than one page.
      state.numbers = [14, 13, 12, 11, 10, 9, 8, 7, ...state.numbers];
      await act(() => result.current.refresh());
      await act(async () => release());
      expect(shown(result.current.events)).toEqual([14, 13, 12]);
      expect(result.current).toMatchObject({ loadingMore: false, hasMore: true });
      await act(() => result.current.loadMore());
      expect(shown(result.current.events)).toEqual([14, 13, 12, 11, 10, 9]);
    });

    it("puts an event that committed late in its place on refresh", async () => {
      const { client, state } = slowPages([5, 3]);
      const { result } = renderHook(() => useActivity({ client }));
      await waitFor(() => expect(result.current.events).toHaveLength(2));
      state.numbers = [6, 5, 4, 3];
      await act(() => result.current.refresh());
      expect(shown(result.current.events)).toEqual([6, 5, 4, 3]);
    });
  });

  it("waits while disabled", async () => {
    const { client, handler } = setup();
    const { result, rerender } = renderHook(({ enabled }) => useActivity({ client, enabled }), {
      initialProps: { enabled: false },
    });
    expect(result.current.status).toBe("idle");
    expect(handler).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.status).toBe("success"));
  });

  it("does not fetch again when the caller passes equal filters", async () => {
    const { client, handler } = setup();
    const { result, rerender } = renderHook(() => useActivity({ client, target: { type: "invoice", id: "1" } }));
    await waitFor(() => expect(result.current.status).toBe("success"));
    rerender();
    rerender();
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("createOpentrailClient", () => {
  it("throws OpentrailClientError with the status and code", async () => {
    const { client } = setup(() => false);
    const err = await client.feed().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpentrailClientError);
    expect(err).toMatchObject({ status: 403, code: "FORBIDDEN" });
  });

  it("keeps reads inside the organization authorize allows", async () => {
    const { audit, client } = setup(() => ({ organizationId: "org_a" }));
    await audit.log({ action: "invoice.created", actor: abebe, target: invoice, organizationId: "org_a" });
    const other = await audit.log({
      action: "invoice.created",
      actor: abebe,
      target: invoice,
      organizationId: "org_b",
    });
    expect((await client.feed()).events.map((e) => e.organizationId)).toEqual(["org_a"]);
    await expect(client.feed({ organizationId: "org_b" })).rejects.toMatchObject({ status: 403 });
    await expect(client.event(other?.id ?? "")).rejects.toMatchObject({ status: 404 });
  });

  it("reads one event and plugin endpoints", async () => {
    const audit = opentrail({
      database: memoryAdapter(),
      authorize: () => ({ all: true }),
      plugins: [
        {
          id: "stats",
          endpoints: { count: { path: "/stats/:actorId", handler: ({ params }) => ({ actor: params.actorId }) } },
        },
      ],
    });
    const client = createOpentrailClient<typeof audit>({
      baseURL: "https://app.example/api/audit",
      fetch: ((url: string) => audit.handler(new Request(url))) as unknown as typeof fetch,
    });
    const logged = await audit.log({ action: "invoice.created", actor: abebe, target: invoice });
    const { event } = await client.event(logged?.id ?? "");
    expect(event.occurredAt).toEqual(logged?.occurredAt);
    expect(await client.$fetch("/stats/u_abebe")).toEqual({ actor: "u_abebe" });
  });

  it("downloads the events as a file inside the authorize scope", async () => {
    const { audit, client } = setup(() => ({ organizationId: "org_a" }));
    await audit.log({ action: "invoice.created", actor: abebe, target: invoice, organizationId: "org_a" });
    await audit.log({ action: "invoice.created", actor: abebe, target: invoice, organizationId: "org_b" });
    const csv = await client.download({ action: "invoice.created" });
    expect(csv.file.type).toContain("text/csv");
    expect(csv.count).toBe(1);
    expect(csv.nextCursor).toBeUndefined();
    expect((await csv.file.text()).trim().split("\r\n")).toHaveLength(2);
    // Everything in org_a: the event, and the audit_log.exported event the first download logged.
    const nd = await client.download({}, { format: "ndjson" });
    const lines = (await nd.file.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((e) => [e.action, e.organizationId])).toEqual([
      ["audit_log.exported", "org_a"],
      ["invoice.created", "org_a"],
    ]);
    const { client: refused } = setup(() => false);
    await expect(refused.download()).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  });

  it("downloads a large export in parts, newest first", async () => {
    const { audit, client } = setup(() => ({ organizationId: "org_a" }));
    for (let i = 0; i < 3; i++) {
      await audit.log({
        action: "invoice.created",
        actor: abebe,
        target: { type: "invoice", id: `${i}` },
        organizationId: "org_a",
      });
    }
    const first = await client.download({ limit: 2 }, { format: "ndjson" });
    expect(first.count).toBe(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const rest = await client.download({ limit: 2, cursor: first.nextCursor }, { format: "ndjson" });
    expect(rest).toMatchObject({ count: 1 });
    expect(rest.nextCursor).toBeUndefined();
    const lines = [...(await first.file.text()).trim().split("\n"), (await rest.file.text()).trim()];
    expect(lines.map((l) => JSON.parse(l).target.id)).toEqual(["2", "1", "0"]);
  });
});
