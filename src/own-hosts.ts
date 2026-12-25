/**
 * Whether a url is one of a competitor's own pages, by the gateway's rule.
 *
 * 🔴 **The same four conditions as the gateway's `isReadableListingUrl`**
 * (`aeo-backend` `insights-listing-reads.filing.ts`): `https:` only, no
 * userinfo, no port, and a host exactly one of the competitor's. A url is
 * fetched through a paid proxy on the strength of this, and a product url
 * comes from a page the competitor controls; a look-alike host, a port or a
 * `user@` prefix is somewhere that is not the retailer.
 *
 * 🔴 **And nothing two readers take for two addresses**: Node reads
 * `https://www.amazon.com\@evil.com/` as Amazon's, and drops a line break. The
 * live fetcher asks for `new URL(raw).href`, which is what is judged here.
 *
 * Pure. `hosts` are lower-case, as every adapter states them, and a parsed
 * url's hostname always is.
 */
export function isOwnHostUrl(raw: string, hosts: readonly string[]): boolean {
  const url = plainUrl(raw);
  return url !== null && hosts.includes(url.hostname);
}

/** `isOwnHostUrl` but for the host: the address parsed, or `null` where it is refused. */
export function plainUrl(raw: string): URL | null {
  if (/[\\\s\p{Cc}]/u.test(raw)) return null;
  const url = URL.parse(raw);
  return url?.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === ""
    ? url
    : null;
}

/**
 * Whether a url is the store's own to Node, written as another reader may not
 * read it. 🔴 Never opened, so a listing there is one nobody read: unlike one on
 * another host, it may be the very product.
 */
export function isOwnButNotPlain(
  raw: string,
  hosts: readonly string[],
): boolean {
  return (
    !isOwnHostUrl(raw, hosts) && isOwnHostUrl(URL.parse(raw)?.href ?? "", hosts)
  );
}

/** What a failure says of an address that is not opened, never the address itself. */
export const notOpened = (hosts: readonly string[]): string =>
  `not opened: its address is not a plain https one on the store's own site ` +
  `(${hosts.join(", ")})`;

/** `%`, `-`, `.`, `/`, a digit, a letter or `\` in code. */
const PLAIN_IN_CODE = /%(2[5d-f]|3\d|[46][1-9a-f]|[57][\da]|5c)/i;

/**
 * Whether a url is the address of one product's page in the competitor's US
 * store: on its own host, and with the path such a page has there.
 *
 * 🔴 **The path too, because the proxy does not say where a page landed.** A
 * store's own redirecting address (`/gp/redirect.html/dp/…?location=…`) is on
 * its own host and opens anywhere. Nor one with a `..`, or a plain character
 * written in code, which the store may read as another path than the one judged:
 * `/%73/dp/…` is `/s/dp/…` to it. A name's `%C3%89` can be written no other way.
 */
export function isProductAddress(
  raw: string,
  store: { readonly hosts: readonly string[]; readonly productPath: RegExp },
): boolean {
  if (!isOwnHostUrl(raw, store.hosts)) return false;
  const written = raw.split(/[?#]/)[0] ?? "";
  return (
    !PLAIN_IN_CODE.test(written) &&
    !/\/\.{1,2}(\/|$)/.test(written) &&
    store.productPath.test(new URL(raw).pathname)
  );
}

/**
 * The address a page gives as its own, or `null` where it gives none.
 *
 * 🔑 **The nearest thing to where a page landed**, which the proxy does not say.
 * All 647 whole product pages saved of the five stores give one, on their own US
 * host. The one page of a product without it is B&H's "No Longer Available".
 */
export function statedAddress(html: string): string | null {
  for (const [tag] of html.matchAll(/<link\b[^<>]*>/gi)) {
    if (!/\srel=["']canonical["']/i.test(tag)) continue;
    return /\shref=["']([^"']*)["']/i.exec(tag)?.[1] ?? null;
  }
  return null;
}
