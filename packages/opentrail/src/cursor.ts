import { OpentrailError } from "./errors";
import { isEventId } from "./id";

function toBase64Url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  return atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

/** Turns an event id into the opaque cursor apps pass back. */
export function encodeCursor(id: string): string {
  return toBase64Url(id);
}

export function decodeCursor(cursor: string): string {
  let id: string;
  try {
    id = fromBase64Url(cursor);
  } catch {
    throw new OpentrailError("INVALID_CURSOR", "Invalid cursor.");
  }
  if (!isEventId(id)) throw new OpentrailError("INVALID_CURSOR", "Invalid cursor.");
  return id;
}
