/** The names a credential goes by. A bare `key` only as a word: not "monkey". */
const NAMED =
  /(authorization|password|pwd|secret|signature|token|credentials?|(?:api|access|secret|private|auth)[-_ ]?key|(?<![a-z])key)(\\*["']?\s*[:=]\s*\\*["']?)(?:(?:bearer|basic)\s+)?[^\s"',;&<>]+/gi;

const BARE = /\b(bearer|basic)\s+[\w+/=.~-]{16,}/gi;

/**
 * An address's password, `user:…@host`, its `:` and `@` percent-encoded or not
 * and whatever it holds. ⚠️ Bounded, so a long text is read once.
 */
const IN_AN_ADDRESS = /(:(?!\/\/)|%3A(?!%2F%2F))[^\s"'<>]{1,200}(@|%40)/gi;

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
  // The address first: a password holding "token:" is no longer one after it.
  return text
    .replace(IN_AN_ADDRESS, "$1[redacted]$2")
    .replace(NAMED, "$1$2[redacted]")
    .replace(BARE, "$1 [redacted]");
}
