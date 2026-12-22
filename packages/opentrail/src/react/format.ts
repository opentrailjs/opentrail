import type { ActionMap, AuditEvent } from "../index";

/** Matches `REDACTED` in `opentrail`. Kept here so the browser bundle never loads core. */
const REDACTED = "[REDACTED]";
/** Matches `ERASED` in `opentrail`: a value of a person who was erased. */
const ERASED = "[ERASED]";

/** One piece of a feed sentence. Components wrap names and values so they can be styled. */
export type Segment =
  | { kind: "text"; text: string }
  | { kind: "actor"; text: string }
  | { kind: "target"; text: string }
  | { kind: "field"; text: string }
  | { kind: "value"; text: string };

export interface DescribeOptions {
  /** Wording from `defineActions`, as `audit.handler` returns it. */
  actions?: ActionMap;
  /**
   * Name the target in the sentence. Turn it off when the feed already shows
   * one record, so "Abebe updated invoice INV-1" reads "Abebe updated the invoice".
   */
  showTarget?: boolean;
}

const text = (t: string): Segment => ({ kind: "text", text: t });

/** `"billing_email"` to `"billing email"`. */
export function humanize(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
}

/** The actor's display name, or for a person with no name, their id: `"User u_1"`. */
export function actorName(event: Pick<AuditEvent, "actor"> & Partial<Pick<AuditEvent, "erased">>): string {
  const { actor } = event;
  if (actor.name) return actor.name;
  if (event.erased?.includes("actor")) return "An erased person";
  switch (actor.type) {
    case "system":
      return "System";
    case "api_key":
      return "An API key";
    case "agent":
      return "An agent";
    case "user":
      return `User ${actor.id}`;
    default:
      return "Someone";
  }
}

/** The target's display name, e.g. `"INV-1"`, or `"invoice inv_1"` when it has no name. */
export function targetName(event: Pick<AuditEvent, "target">): string {
  const t = event.target;
  if (!t) return "";
  return t.name ?? `${humanize(t.type)} ${t.id}`;
}

/** A changed value as people read it. */
export function formatValue(value: unknown): string {
  if (value === REDACTED) return "hidden";
  if (value === ERASED) return "erased";
  if (value === null || value === undefined || value === "") return "empty";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "string") return value.length > 80 ? `${value.slice(0, 77)}...` : value;
  if (value instanceof Date) return value.toISOString();
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    json = String(value);
  }
  return json.length > 80 ? `${json.slice(0, 77)}...` : json;
}

const isSelf = (event: AuditEvent) =>
  !!event.target && event.target.type === "user" && event.target.id === event.actor.id;

function targetPart(event: AuditEvent, showTarget: boolean): Segment[] {
  if (!event.target) return [];
  if (!showTarget) return [text(`the ${humanize(event.target.type)}`)];
  if (event.target.name) return [text(`${humanize(event.target.type)} `), { kind: "target", text: event.target.name }];
  return [{ kind: "target", text: targetName(event) }];
}

function change(field: string, before: unknown, after: unknown, on: Segment[] = []): Segment[] {
  return [
    text("changed "),
    { kind: "field", text: humanize(field) },
    ...on,
    text(" from "),
    { kind: "value", text: formatValue(before) },
    text(" to "),
    { kind: "value", text: formatValue(after) },
  ];
}

/** Fills a `defineActions` message such as `"{actor} sent invoice {target}"`. */
function fromTemplate(template: string, event: AuditEvent): Segment[] {
  const out: Segment[] = [];
  const re = /\{(actor|target|targetType|metadata\.[A-Za-z0-9_]+)\}/g;
  let last = 0;
  for (const m of template.matchAll(re)) {
    if (m.index > last) out.push(text(template.slice(last, m.index)));
    const key = m[1] as string;
    if (key === "actor") out.push({ kind: "actor", text: actorName(event) });
    else if (key === "target") out.push({ kind: "target", text: targetName(event) });
    else if (key === "targetType") out.push(text(event.target ? humanize(event.target.type) : ""));
    else out.push({ kind: "value", text: formatValue(event.metadata?.[key.slice("metadata.".length)]) });
    last = m.index + m[0].length;
  }
  if (last < template.length) out.push(text(template.slice(last)));
  return out;
}

type Builder = (event: AuditEvent, actor: Segment, target: Segment[]) => Segment[];

/** "Abebe changed Sara's role from member to admin", for a person's role in the app or an organization. */
function roleChange(e: AuditEvent, actor: Segment, target: Segment[]): Segment[] {
  const role = e.changes?.role;
  const whose = isSelf(e) ? [text("their")] : [...target, text("'s")];
  if (!role) return [actor, text(" changed the role of "), ...(isSelf(e) ? [text("themselves")] : target)];
  return [
    actor,
    text(" changed "),
    ...whose,
    text(" role from "),
    { kind: "value", text: formatValue(role.before) },
    text(" to "),
    { kind: "value", text: formatValue(role.after) },
  ];
}

/** "Abebe linked their google account", or "Abebe linked a google account to Sara". */
function linked(e: AuditEvent, actor: Segment, target: Segment[], verb: "linked" | "unlinked"): Segment[] {
  const provider = typeof e.metadata?.provider === "string" ? e.metadata.provider : "sign-in";
  const value: Segment = { kind: "value", text: provider };
  if (isSelf(e) || !e.target) return [actor, text(` ${verb} their `), value, text(" account")];
  return [actor, text(` ${verb} a `), value, text(verb === "linked" ? " account to " : " account from "), ...target];
}

/** "Abebe added the passkey Laptop", or "a passkey" when it has no name. */
function passkey(e: AuditEvent, actor: Segment, verb: "added" | "removed"): Segment[] {
  const name = e.metadata?.name;
  return typeof name === "string" && name !== ""
    ? [actor, text(` ${verb} the passkey `), { kind: "value", text: name }]
    : [actor, text(` ${verb} a passkey`)];
}

/** The wording for the actions the Better Auth plugin records. */
const builtIn: Record<string, Builder> = {
  // An admin who creates a user is the actor, and the new user the target.
  "user.signed_up": (e, actor, target) =>
    isSelf(e) || !e.target ? [actor, text(" signed up")] : [actor, text(" created an account for "), ...target],
  "user.signed_in": (e, actor) =>
    e.outcome === "failure"
      ? e.actor.id === "unknown"
        ? [text("Failed sign-in with an unknown email")]
        : [text("Failed sign-in for "), actor]
      : [actor, text(" signed in")],
  "user.signed_out": (_e, actor) => [actor, text(" signed out")],
  "user.deleted": (e, actor, target) =>
    isSelf(e) || !e.target ? [actor, text(" deleted their account")] : [actor, text(" deleted "), ...target],
  "user.password_changed": (e, actor, target) =>
    isSelf(e) || !e.target
      ? [actor, text(" changed their password")]
      : [actor, text(" changed the password of "), ...target],
  "user.password_reset": (e, actor, target) =>
    isSelf(e) || !e.target
      ? [actor, text(" reset their password")]
      : [actor, text(" reset the password of "), ...target],
  "user.email_verified": (_e, actor) => [actor, text(" verified their email")],
  "user.email_changed": (e, actor, target) =>
    isSelf(e) || !e.target ? [actor, text(" changed their email")] : [actor, text(" changed the email of "), ...target],
  "user.two_factor_enabled": (e, actor, target) =>
    isSelf(e) || !e.target
      ? [actor, text(" turned on two-factor sign-in")]
      : [actor, text(" turned on two-factor sign-in for "), ...target],
  "user.two_factor_disabled": (e, actor, target) =>
    isSelf(e) || !e.target
      ? [actor, text(" turned off two-factor sign-in")]
      : [actor, text(" turned off two-factor sign-in for "), ...target],
  "user.impersonation_started": (_e, actor, target) => [actor, text(" started impersonating "), ...target],
  "user.impersonation_stopped": (_e, actor, target) => [actor, text(" stopped impersonating "), ...target],
  "user.banned": (_e, actor, target) => [actor, text(" banned "), ...target],
  "user.unbanned": (_e, actor, target) => [actor, text(" lifted the ban on "), ...target],
  "user.role_changed": (e, actor, target) => roleChange(e, actor, target),
  "user.password_set": (e, actor, target) =>
    isSelf(e) || !e.target ? [actor, text(" set a password")] : [actor, text(" set the password of "), ...target],
  "user.session_revoked": (e, actor, target) => {
    const which = e.metadata?.sessions;
    if (isSelf(e) || !e.target) {
      if (which === "one") return [actor, text(" ended one of their sessions")];
      if (which === "others") return [actor, text(" signed out their other sessions")];
      return [actor, text(" signed out everywhere")];
    }
    if (which === "one") return [actor, text(" ended a session of "), ...target];
    return [actor, text(" signed "), ...target, text(" out everywhere")];
  },
  "user.account_linked": (e, actor, target) => linked(e, actor, target, "linked"),
  "user.account_unlinked": (e, actor, target) => linked(e, actor, target, "unlinked"),
  "user.passkey_added": (e, actor) => passkey(e, actor, "added"),
  "user.passkey_removed": (e, actor) => passkey(e, actor, "removed"),
  "api_key.created": (_e, actor, target) => [actor, text(" created the API key "), ...target],
  "api_key.updated": (_e, actor, target) => [actor, text(" changed the API key "), ...target],
  "api_key.deleted": (_e, actor, target) => [actor, text(" deleted the API key "), ...target],
  "organization.created": (_e, actor, target) => [actor, text(" created the organization "), ...target],
  "organization.updated": (e, actor, target) => {
    const name = e.changes?.name;
    if (!name) return [actor, text(" changed the organization "), ...target];
    return [
      actor,
      text(" renamed the organization from "),
      { kind: "value", text: formatValue(name.before) },
      text(" to "),
      { kind: "value", text: formatValue(name.after) },
    ];
  },
  "organization.deleted": (_e, actor, target) => [actor, text(" deleted the organization "), ...target],
  "organization.invitation_canceled": (_e, actor, target) => [actor, text(" canceled the invitation for "), ...target],
  "organization.invitation_rejected": (_e, actor) => [actor, text(" declined the invitation to the organization")],
  "organization.member_added": (e, actor, target) =>
    isSelf(e)
      ? [actor, text(" joined the organization")]
      : [actor, text(" added "), ...target, text(" to the organization")],
  "organization.member_removed": (e, actor, target) =>
    isSelf(e) || e.metadata?.left === true
      ? [actor, text(" left the organization")]
      : [actor, text(" removed "), ...target, text(" from the organization")],
  "organization.member_role_changed": (e, actor, target) => roleChange(e, actor, target),
  "organization.invitation_sent": (e, actor, target) => {
    const role = e.metadata?.role;
    return [
      actor,
      text(" invited "),
      ...target,
      ...(typeof role === "string" ? [text(" as "), { kind: "value", text: role } as Segment] : []),
    ];
  },
};

function generic(event: AuditEvent, actor: Segment, target: Segment[], showTarget: boolean): Segment[] {
  const dot = event.action.lastIndexOf(".");
  const resource = humanize(event.action.slice(0, dot));
  const verb = humanize(event.action.slice(dot + 1));
  const failed = event.outcome === "failure";

  if (verb === "updated" && event.changes) {
    const entries = Object.entries(event.changes);
    if (entries.length === 1) {
      const [field, { before, after }] = entries[0] as [string, { before: unknown; after: unknown }];
      // "Abebe changed price from 100 to 120" when the feed shows one record,
      // "Abebe changed price on invoice INV-1 from 100 to 120" otherwise.
      const on = showTarget && event.target ? [text(" on "), ...target] : [];
      const sentence = [actor, text(" "), ...change(field, before, after, on)];
      return failed ? [text("Failed: "), ...sentence] : sentence;
    }
  }

  // "invoice.payment_failed" reads "Payment failed on invoice INV-1": the verb
  // is a phrase of its own, so the actor would not fit in front of it.
  if (verb.includes(" ")) {
    const phrase = verb.charAt(0).toUpperCase() + verb.slice(1);
    const sentence = target.length ? [text(`${phrase} on `), ...target] : [text(`${phrase} (${resource})`)];
    return failed ? [text("Failed: "), ...sentence] : sentence;
  }

  const object = target.length ? target : [text(resource)];
  const sentence = [actor, text(` ${verb} `), ...object];
  return failed ? [text("Failed: "), ...sentence] : sentence;
}

/**
 * "Sara (on behalf of Abebe) updated invoice INV-1": the person the actor acted
 * for, after the actor. Named when they are the event's target, else by id.
 */
function onBehalf(event: AuditEvent, sentence: Segment[]): Segment[] {
  const id = event.actor.onBehalfOf;
  const at = sentence.findIndex((s) => s.kind === "actor");
  if (!id || at === -1) return sentence;
  const t = event.target;
  const name = t?.type === "user" && t.id === id && t.name ? t.name : `user ${id}`;
  return [
    ...sentence.slice(0, at + 1),
    text(" (on behalf of "),
    { kind: "actor", text: name },
    text(")"),
    ...sentence.slice(at + 1),
  ];
}

/**
 * The sentence for one event, in pieces. The message from `defineActions` wins,
 * then the built-in wording for auth events, then a sentence built from the action name.
 */
export function describeEvent(event: AuditEvent, options: DescribeOptions = {}): Segment[] {
  const showTarget = options.showTarget ?? true;
  const template = options.actions?.[event.action]?.message;
  if (template) return onBehalf(event, fromTemplate(template, event));
  const actor: Segment = { kind: "actor", text: actorName(event) };
  const build = builtIn[event.action];
  // Auth events happen to people, so they always name the person: "Abebe removed Sara".
  if (build)
    return onBehalf(event, build(event, actor, event.target ? [{ kind: "target", text: targetName(event) }] : []));
  return onBehalf(event, generic(event, actor, targetPart(event, showTarget), showTarget));
}

/** The sentence for one event as plain text, e.g. `"Abebe changed price from 100 to 120"`. */
export function formatEvent(event: AuditEvent, options: DescribeOptions = {}): string {
  return describeEvent(event, options)
    .map((s) => s.text)
    .join("");
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

/** `"5 minutes ago"`, `"yesterday"`, or `"just now"` for the last minute. */
export function relativeTime(date: Date, now: Date = new Date(), locale?: string): string {
  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  if (Math.abs(seconds) < 60) return "just now";
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
  }
  return rtf.format(Math.round(seconds / 60), "minute");
}
