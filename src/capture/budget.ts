/**
 * The per-run capture ledger.
 *
 * 🔑 **Asked BEFORE the capture is made, and that is the whole point.** A
 * budget checked afterwards is a report: the page is already fetched, already
 * posted and already stored, and the number only says how far past the line the
 * run went. `request()` is therefore the thing that spends, not a predicate a
 * caller may ignore.
 *
 * ⚠️ **Counted in captures, not in requests or bytes.** The gateway's quota is
 * a count of stored artefacts, so anything else here would be a second unit
 * that has to be converted — and a conversion is a place for the two to
 * disagree about whether a budget was kept.
 *
 * Pure and separate from the capturer because this is the rule an operator
 * argues about, and it is worth varying without a network or a gateway.
 */

export type BudgetAnswer =
  | { readonly kind: "allowed" }
  /** The run has spent its budget. Distinct from never having had one. */
  | { readonly kind: "exhausted"; readonly limit: number }
  /** No captures were asked for at all. */
  | { readonly kind: "disabled" };

export class CaptureBudget {
  private used = 0;
  private closed = false;

  constructor(
    private readonly limit: number,
    private readonly enabled: boolean,
  ) {}

  /**
   * Take one capture from the budget, or say why not.
   *
   * ⚠️ Not idempotent, deliberately. It is the spend.
   */
  request(): BudgetAnswer {
    if (!this.enabled) return { kind: "disabled" };
    if (this.closed || this.used >= this.limit) {
      return { kind: "exhausted", limit: this.limit };
    }
    this.used += 1;
    return { kind: "allowed" };
  }

  /**
   * Hand a capture back when it never happened.
   *
   * 🔑 Called when the page could not be read or the gateway kept nothing: it
   * consumed no storage, so charging the run for it would skip evidence for the
   * items that came after. 🔴 **Not for a picture too large to keep**: it
   * arrived and was paid for, and handed back it would buy another.
   *
   * ⚠️ A failed capture is still **recorded** as `failed` — refunding the
   * budget is not the same as pretending it did not happen.
   */
  refund(): void {
    if (this.used > 0) this.used -= 1;
  }

  /**
   * No more this run, whatever is left of the budget: the organization's own
   * limit is spent, the gateway would refuse every other one, or no picture
   * comes of the pages. ⚠️ A flag, because a capture under way may still be
   * refunded.
   */
  close(): void {
    this.closed = true;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get spent(): number {
    return this.used;
  }

  get remaining(): number {
    return this.enabled && !this.closed
      ? Math.max(this.limit - this.used, 0)
      : 0;
  }
}
