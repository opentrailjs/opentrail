import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Authorize, defineActions, memoryAdapter, opentrail } from "../../src/index";
import { ActivityFeed, ChangeList, createOpentrailClient, OpentrailClientError, useActivity } from "../../src/react";

afterEach(cleanup);

const actions = defineActions({
  "invoice.created": { target: "invoice" },
  "invoice.updated": { target: "invoice" },
  "invoice.sent": { target: "invoice", message: "{actor} sent invoice {target}" },
});

const abebe = { type: "user" as const, id: "u_abebe", name: "Abebe" };

function setup(authorize: Authorize | null = () => true) {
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
    expect((await client.feed({ organizationId: "org_b" })).events.map((e) => e.organizationId)).toEqual(["org_a"]);
    await expect(client.event(other?.id ?? "")).rejects.toMatchObject({ status: 404 });
  });

  it("reads one event and plugin endpoints", async () => {
    const audit = opentrail({
      database: memoryAdapter(),
      authorize: () => true,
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
});
