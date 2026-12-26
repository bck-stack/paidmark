import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ModeProvider } from "./mode";

describe("Studio tab URL persistence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("writes the chosen studio tab into ?tab= and restores it on popstate", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({ error: "offline" }),
      }),
    );
    window.history.replaceState(null, "", "/?tab=passkey&mode=plain");

    render(
      <ModeProvider>
        <App />
      </ModeProvider>,
    );

    const escrowBtn = await screen.findByTestId("tab-escrow");
    act(() => escrowBtn.click());

    const params = new URLSearchParams(window.location.search);
    expect(params.get("tab")).toBe("escrow");
    expect(params.get("mode")).toBe("plain");
    expect(escrowBtn.getAttribute("aria-current")).toBe("page");

    act(() => {
      window.history.replaceState(null, "", "/?tab=invoice&mode=plain");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(screen.getByTestId("tab-invoice").getAttribute("aria-current")).toBe("page");
  });
});
