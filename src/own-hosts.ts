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
 * Pure. `hosts` are lower-case, as every adapter states them, and a parsed
 * url's hostname always is.
 */
export function isOwnHostUrl(raw: string, hosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    hosts.includes(url.hostname)
  );
}

/**
 * Whether a url is the address of one product's page in the competitor's US
 * store: on its own host, and with the path such a page has there.
 *
 * 🔴 **The path too, because the proxy does not say where a page landed.** A
 * store's own redirecting address (`/gp/redirect.html/dp/…?location=…`) is on
 * its own host and opens anywhere.
 */
export function isProductAddress(
  raw: string,
  store: { readonly hosts: readonly string[]; readonly productPath: RegExp },
): boolean {
  return (
    isOwnHostUrl(raw, store.hosts) &&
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
