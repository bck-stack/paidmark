import { Component, type ReactNode } from "react";

/**
 * What a visitor sees instead of an empty page when a part of it could not be drawn or loaded, for
 * example because the page was open while a new version went live. React writes the error to the
 * console, and `monitoring.ts` reports it from there.
 */
export class PageGuard extends Component<{ children: ReactNode; reload?: () => void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="mx-auto max-w-[480px] px-5 py-16 text-center" role="alert" data-testid="page-guard">
        <h1 className="text-[24px] font-bold text-ink">This page did not load completely</h1>
        <p className="mt-3 text-[16px] leading-relaxed text-ink-soft">Invoices and payments are on the ledger, so nothing is lost. Loading the page again usually helps.</p>
        <button
          type="button"
          className="mt-6 rounded-xl bg-ink px-6 py-3 text-[16px] font-semibold text-white"
          onClick={() => (this.props.reload ? this.props.reload() : window.location.reload())}
        >
          Load the page again
        </button>
      </main>
    );
  }
}
