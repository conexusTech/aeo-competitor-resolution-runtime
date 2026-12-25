/**
 * Whether the gateway's answer to one picture is one every other would get too:
 * each is paid for before it is posted.
 *
 * 🔴 One refusal may be that page's own; the same one twice in a row, for two
 * pages, is not. ⚠️ A 404 too: the gateway answers it for a product removed
 * from the list while a run goes on. In a daily check it normally does not, but
 * can for one page, as where a look-up stored that product's picture under
 * another address meanwhile.
 */
export class Refusals {
  private last: { readonly status: number; readonly url: string } | null = null;

  /** One was taken: the count starts again. */
  taken(): void {
    this.last = null;
  }

  /** @param status `null` where nobody answered. */
  endTheRest(url: string, status: number | null): boolean {
    if (status === null || status === 401 || status === 403) return true;
    const before = this.last;
    this.last = { status, url };
    return before?.status === status && before.url !== url;
  }
}
