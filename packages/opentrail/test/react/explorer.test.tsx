import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { countFilters, explorerParams, LogExplorer, startOfDay, useLogExplorer } from "../../src/explorer";
import { type Authorize, defineActions, memoryAdapter, opentrail } from "../../src/index";
import { createOpentrailClient } from "../../src/react";

afterEach(cleanup);

const actions = defineActions({
  "invoice.created": { target: "invoice" },
  "invoice.paid": { target: "invoice" },
  "member.removed": { target: "member" },
});

const abebe = { type: "user" as const, id: "u_abebe", name: "Abebe" };
const sara = { type: "user" as const, id: "u_sara", name: "Sara" };

async function setup(authorize: Authorize = () => ({ all: true })) {
  const audit = opentrail({ database: memoryAdapter(), actions, logger: { warn: vi.fn() }, authorize });
  const handler = vi.fn((url: string, init?: RequestInit) =>
    audit.handler(new Request(url, { method: init?.method ?? "GET", headers: init?.headers ?? {} })),
  );
  const client = createOpentrailClient<typeof audit>({
    baseURL: "https://app.example/api/audit",
    fetch: handler as unknown as typeof fetch,
  });
  await audit.log({
    action: "invoice.created",
    actor: abebe,
    target: { type: "invoice", id: "inv_1", name: "INV-1" },
    organizationId: "org_a",
    context: { traceId: "trace_1", ip: "10.0.0.1" },
  });
  await audit.log({
    action: "invoice.paid",
    actor: sara,
    target: { type: "invoice", id: "inv_1", name: "INV-1" },
    organizationId: "org_a",
    context: { traceId: "trace_1" },
  });
  await audit.log({
    action: "member.removed",
    outcome: "failure",
    actor: sara,
    target: { type: "member", id: "m_9", name: "Dawit" },
    organizationId: "org_a",
  });
  await audit.log({
    action: "invoice.paid",
    actor: abebe,
    target: { type: "invoice", id: "inv_7" },
    organizationId: "org_b",
  });
  return { audit, client, handler };
}

const rows = () => screen.getAllByRole("row").slice(1);
const urls = (handler: ReturnType<typeof vi.fn>) => handler.mock.calls.map((c) => String(c[0]));

describe("explorerParams", () => {
  it("turns the filters into a feed query, with the whole last day included", () => {
    const params = explorerParams({
      search: "  inv ",
      action: "invoice.paid",
      outcome: "failure",
      actor: { id: "u_1", name: "Ann" },
      target: { type: "invoice", id: "inv_1", name: "INV-1" },
      traceId: "t1",
      onBehalfOf: "u_2",
      organizationId: " org_a ",
      from: "2026-12-01",
      to: "2026-12-31",
    });
    expect(params).toEqual({
      search: "inv",
      action: "invoice.paid",
      outcome: "failure",
      actor: { id: "u_1" },
      target: { type: "invoice", id: "inv_1" },
      traceId: "t1",
      onBehalfOf: "u_2",
      organizationId: "org_a",
      from: new Date(2026, 11, 1),
      to: new Date(2027, 0, 1),
    });
    expect(explorerParams({ search: "  ", from: "not a day", organizationId: " " })).toEqual({});
    expect(startOfDay("2026-02-30")).toEqual(new Date(2026, 2, 2));
    expect(countFilters({ search: " ", action: "a", actor: { id: "u" } })).toBe(2);
  });
});

describe("LogExplorer", () => {
  it("shows every event authorize allows, newest first, with the result", async () => {
    const { client } = await setup(() => ({ organizationId: "org_a" }));
    render(<LogExplorer client={client} searchDelay={0} locale="en-US" />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows()[0]?.textContent).toContain("Sara");
    expect(rows()[0]?.textContent).toContain("Failed");
    expect(rows()[2]?.textContent).toContain("INV-1");
    // The organization field is for admins only.
    expect(screen.queryByLabelText("Organization")).toBeNull();
  });

  it("searches once typing stops and filters by action and result", async () => {
    const { client, handler } = await setup(() => ({ organizationId: "org_a" }));
    render(<LogExplorer client={client} searchDelay={0} />);
    await waitFor(() => expect(rows()).toHaveLength(3));

    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "dawit" } });
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(urls(handler).some((u) => u.includes("search=dawit"))).toBe(true);

    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "" } });
    await waitFor(() => expect(rows()).toHaveLength(3));
    // Every defined action is offered, not only the ones on this page.
    const options = within(screen.getByLabelText("Action"))
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual(["All actions", "invoice created", "invoice paid", "member removed"]);

    fireEvent.change(screen.getByLabelText("Action"), { target: { value: "invoice.paid" } });
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.change(screen.getByLabelText("Action"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Result"), { target: { value: "failure" } });
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]?.textContent).toContain("Dawit");

    fireEvent.click(screen.getByText("Clear filters"));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it("opens one event and narrows to its person, record or trace", async () => {
    const { client } = await setup(() => ({ organizationId: "org_a" }));
    render(<LogExplorer client={client} searchDelay={0} />);
    await waitFor(() => expect(rows()).toHaveLength(3));

    fireEvent.click(within(rows()[2] as HTMLElement).getByRole("button"));
    const detail = screen.getByRole("region", { name: "Event details" });
    expect(detail.textContent).toContain("10.0.0.1");
    expect(detail.textContent).toContain("trace_1");

    fireEvent.click(within(detail).getByText("Whole trace"));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.getByText(/Trace: trace_1/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Event details" })).toBeNull();

    fireEvent.click(screen.getByLabelText("Remove filter: Trace: trace_1"));
    await waitFor(() => expect(rows()).toHaveLength(3));

    fireEvent.click(within(rows()[0] as HTMLElement).getByRole("button"));
    fireEvent.click(screen.getByText("Only this person"));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.getByText(/Person: Sara/)).toBeTruthy();

    fireEvent.click(within(rows()[1] as HTMLElement).getByRole("button"));
    fireEvent.click(screen.getByText("Only this record"));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getByText(/Record: INV-1/)).toBeTruthy();
  });

  it("narrows to what was done for the person an agent acted for", async () => {
    const { audit, client } = await setup(() => ({ organizationId: "org_a" }));
    await audit.log({
      action: "invoice.paid",
      actor: { type: "agent", id: "agent_1", onBehalfOf: "u_abebe" },
      target: { type: "invoice", id: "inv_2" },
      organizationId: "org_a",
    });
    render(<LogExplorer client={client} searchDelay={0} />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    // The plain event has no such button.
    fireEvent.click(within(rows()[1] as HTMLElement).getByRole("button"));
    expect(
      within(screen.getByRole("region", { name: "Event details" })).queryByText("Done for this person"),
    ).toBeNull();
    fireEvent.click(within(rows()[0] as HTMLElement).getByRole("button"));
    fireEvent.click(within(screen.getByRole("region", { name: "Event details" })).getByText("Done for this person"));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getByText(/For: u_abebe/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Remove filter: For: u_abebe"));
    await waitFor(() => expect(rows()).toHaveLength(4));
  });

  it("moves focus to the details it opens, named in the row's aria-controls, and back when they close", async () => {
    const { client } = await setup();
    render(<LogExplorer client={client} searchDelay={0} />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    const open = within(rows()[0] as HTMLElement).getByRole("button");
    expect(open.getAttribute("aria-controls")).toBeNull();
    fireEvent.click(open);
    const detail = screen.getByRole("region", { name: "Event details" });
    expect(detail.id).not.toBe("");
    expect(open.getAttribute("aria-controls")).toBe(detail.id);
    expect(document.activeElement).toBe(detail);
    fireEvent.click(within(detail).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: "Event details" })).toBeNull();
    expect(document.activeElement).toBe(open);
  });

  it("lets an admin pick the organization, inside what authorize allows", async () => {
    const { client } = await setup(() => ({ all: true }));
    render(<LogExplorer client={client} searchDelay={0} showOrganization />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    fireEvent.change(screen.getByLabelText("Organization"), { target: { value: "org_b" } });
    await waitFor(() => expect(rows()).toHaveLength(1));
  });

  it("never shows another organization to a customer, whatever the page asks for", async () => {
    const { client } = await setup(() => ({ organizationId: "org_a" }));
    render(<LogExplorer client={client} searchDelay={0} defaultFilters={{ organizationId: "org_b" }} />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("You don't have access to these events."));
    expect(screen.queryAllByRole("row")).toHaveLength(0);
  });

  it("says so when authorize refuses", async () => {
    const { client } = await setup(() => false);
    render(<LogExplorer client={client} searchDelay={0} />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("You don't have access to these events."));
  });

  it("downloads what matches the filters", async () => {
    const { client, handler } = await setup(() => ({ organizationId: "org_a" }));
    const { result } = renderHook(() =>
      useLogExplorer({ client, searchDelay: 0, defaultFilters: { outcome: "failure" } }),
    );
    await waitFor(() => expect(result.current.feed.events).toHaveLength(1));
    let file: Blob | undefined;
    await act(async () => {
      file = (await result.current.download("ndjson")).file;
    });
    expect(
      urls(handler).some((u) => u.includes("/export?") && u.includes("outcome=failure") && u.includes("format=ndjson")),
    ).toBe(true);
    expect((await file?.text())?.trim().split("\n")).toHaveLength(1);
  });

  it("says when a downloaded file was cut, and downloads the next part", async () => {
    const { client, handler } = await setup();
    // As if more events matched than one file holds: the server cuts every file at 2 here.
    const wrapped = handler.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    handler.mockImplementation((url: string, init?: RequestInit) =>
      wrapped(url.includes("/export?") ? `${url}&limit=2` : url, init),
    );
    render(<LogExplorer client={client} searchDelay={0} />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    fireEvent.click(screen.getByRole("button", { name: "Download CSV" }));
    const note = await screen.findByRole("status");
    expect(note.textContent).toContain("The file has the newest 2 events that match.");
    fireEvent.click(within(note).getByRole("button", { name: "download the next part" }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    const exports = urls(handler).filter((u) => u.includes("/export?"));
    expect(exports).toHaveLength(2);
    expect(exports[1]).toContain("cursor=");
  });

  it("tells the app about filter changes, e.g. to keep them in the URL", async () => {
    const { client } = await setup();
    const onFiltersChange = vi.fn();
    const { result } = renderHook(() => useLogExplorer({ client, onFiltersChange }));
    act(() => result.current.setFilters({ action: "invoice.paid", search: "" }));
    expect(onFiltersChange).toHaveBeenLastCalledWith({ action: "invoice.paid" });
    act(() => result.current.clearFilters("action"));
    expect(onFiltersChange).toHaveBeenLastCalledWith({});
    expect(result.current.activeFilters).toBe(0);
  });

  it("fetches once when the client is made during render", async () => {
    const { handler } = await setup();
    const { result } = renderHook(() =>
      useLogExplorer({
        client: createOpentrailClient({
          baseURL: "https://app.example/api/audit",
          fetch: handler as unknown as typeof fetch,
        }),
      }),
    );
    await waitFor(() => expect(result.current.feed.status).toBe("success"));
    await waitFor(() => expect(result.current.actionOptions.length).toBeGreaterThan(0));
    // Renders that follow must not ask again.
    await new Promise((r) => setTimeout(r, 100));
    expect(urls(handler).filter((u) => u.includes("/actions"))).toHaveLength(1);
    expect(urls(handler).filter((u) => !u.includes("/actions"))).toHaveLength(1);
  });
});
