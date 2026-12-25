/**
 * `text` with any credential in it replaced, found by the form it is written
 * in: a named one (`token=…`, `Authorization: Bearer …`), a bare bearer or
 * basic value, and the password of a proxy address (`user:…@host`).
 *
 * 🔴 **For every word of an error that leaves this container.** A message is
 * whatever the thrower quoted; Node quotes a whole `Authorization` header it
 * refuses to send.
 */
export function withoutCredentials(text: string): string {
  return text
    .replace(
      /(authorization|password|secret|signature|token|api[-_ ]?key)(["']?\s*[:=]\s*["']?)(?:(?:bearer|basic)\s+)?[^\s"',;&<>]+/gi,
      "$1$2[redacted]",
    )
    .replace(/\b(bearer|basic)\s+[\w+/=.~-]{16,}/gi, "$1 [redacted]")
    .replace(/:[^\s:@/"']+@/g, ":[redacted]@");
}
