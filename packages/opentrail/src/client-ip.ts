/**
 * Where `toNodeHandler` and `toFastifyHandler` put the client address the
 * server knows (the socket's, or the framework's `req.ip`, which follows its
 * trust proxy setting) on the `Request` they make. A symbol, so no header a
 * client sends can set it; `Symbol.for`, so every copy of the package reads it.
 */
export const CLIENT_IP: unique symbol = Symbol.for("opentrail.client-ip");

/** The address a Node mount helper got from the server, if this request came through one. */
export function bridgedIp(request: Request): string | undefined {
  const value = (request as unknown as { [CLIENT_IP]?: unknown })[CLIENT_IP];
  return typeof value === "string" ? value : undefined;
}

/** Records the server's client address on a `Request` a mount helper made. */
export function setBridgedIp(request: Request, ip: string | undefined): void {
  if (ip) Object.defineProperty(request, CLIENT_IP, { value: ip });
}
