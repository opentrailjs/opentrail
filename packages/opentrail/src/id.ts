const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let lastMs = -1;
let seq = 0;

function randomBytes(n: number): Uint8Array {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return bytes;
}

function seed(): number {
  const b = randomBytes(2);
  // 11 random bits leaves room to count up inside one millisecond.
  return (((b[0] ?? 0) << 8) | (b[1] ?? 0)) & 0x7ff;
}

/** How far a clock may be set back before new ids follow it. */
const MAX_ROLLBACK = 10_000;

/**
 * Generates a UUIDv7 (RFC 9562). Ids made in the same process sort in the
 * order they were made, even within one millisecond or when the clock is set
 * back a little. A clock that was far ahead and is put right is followed:
 * keeping the order would stamp events with a time that is wrong for as long.
 */
export function generateId(now: number = Date.now()): { id: string; ms: number } {
  let ms = now;
  if (ms <= lastMs && lastMs - ms <= MAX_ROLLBACK) {
    ms = lastMs;
    seq += 1;
    if (seq > 0xfff) {
      ms = lastMs + 1;
      seq = seed();
    }
  } else {
    seq = seed();
  }
  lastMs = ms;

  const bytes = randomBytes(16);
  // 48-bit timestamp
  let t = ms;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = t % 256;
    t = Math.floor(t / 256);
  }
  // version 7 + 12-bit counter
  bytes[6] = 0x70 | ((seq >> 8) & 0x0f);
  bytes[7] = seq & 0xff;
  // variant 10
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);

  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { id, ms };
}

export function isEventId(value: string): boolean {
  return UUID_V7.test(value);
}

/** The millisecond timestamp inside a UUIDv7. */
export function idTimestamp(id: string): number {
  return Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16);
}

function msHex(ms: number): string {
  // An id has 48 bits for its time: a later date, such as the last one a Date can hold, is after every id.
  const hex = Math.min(0xffff_ffff_ffff, Math.max(0, Math.floor(ms)))
    .toString(16)
    .padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}`;
}

/** The lowest possible UUIDv7 for a millisecond. Every event made at or after `ms` sorts above it. */
export function minIdAt(ms: number): string {
  return `${msHex(ms)}-7000-8000-000000000000`;
}

/** The highest possible UUIDv7 for a millisecond. Every event made at or before `ms` sorts at or below it. */
export function maxIdAt(ms: number): string {
  return `${msHex(ms)}-7fff-bfff-ffffffffffff`;
}
