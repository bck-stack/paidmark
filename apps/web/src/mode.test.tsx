import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { COPY, ModeProvider, useAmount, useMode, withMode } from "./mode";

/** Every string inside a nested copy object. */
function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === "object") return Object.values(v).flatMap(strings);
  return [];
}

function Probe() {
  const { mode, setMode, copy } = useMode();
  return (
    <div>
      <h1 data-testid="title">{copy.heroTitle}</h1>
      <p data-testid="mode">{mode}</p>
      <button type="button" onClick={() => setMode(mode === "plain" ? "technical" : "plain")}>
        toggle
      </button>
    </div>
  );
}

describe("Plain and Technical copy", () => {
  it("leads with the file that opens, and says that a wrong payment comes back and one euro is one EURC", () => {
    expect(COPY.plain.heroTitle).toBe("Your client pays. The file opens.");
    expect(COPY.plain.heroSubtitle).toMatch(/checks every piece of it: all right, and you are paid; one wrong, and the money goes back/);
    const points = COPY.plain.heroPoints.flat().join(" ");
    expect(points).toMatch(/One euro is one EURC, or the client pays USDC at today's rate/);
    expect(points).toMatch(/above the amount returns in the transaction that pays the invoice/);
    expect(COPY.plain.invoiceBuilderSubtitle).toMatch(/USDC/);
    expect(COPY.technical.invoiceBuilderSubtitle).toMatch(/EURC \(EUR only, face value, the default\)/);
  });

  it("never promises bank euros: euros are what you bill, EURC, USDC or XLM is what settles", () => {
    for (const s of [...strings(COPY.plain), ...strings(COPY.technical)]) {
      expect(s).not.toMatch(/paid in euros/i);
    }
  });

  it("has the same keys in both modes", () => {
    expect(Object.keys(COPY.technical).sort()).toEqual(Object.keys(COPY.plain).sort());
    expect(Object.keys(COPY.technical.tabs)).toEqual(Object.keys(COPY.plain.tabs));
  });
});

describe("ModeProvider", () => {
  it("defaults to Plain and switches to Technical, persisting the choice and mirroring it in ?mode=", () => {
    render(
      <ModeProvider>
        <Probe />
      </ModeProvider>,
    );
    expect(screen.getByTestId("title").textContent).toBe(COPY.plain.heroTitle);
    expect(document.documentElement.dataset.mode).toBe("plain");
    act(() => screen.getByRole("button", { name: "toggle" }).click());
    expect(screen.getByTestId("mode").textContent).toBe("technical");
    expect(screen.getByTestId("title").textContent).toBe(COPY.technical.heroTitle);
    expect(window.localStorage.getItem("paidmark-mode")).toBe("technical");
    expect(new URLSearchParams(window.location.search).get("mode")).toBe("technical");
    expect(document.documentElement.dataset.mode).toBe("technical");
  });

  it("reads ?mode=technical from the URL before localStorage", () => {
    window.localStorage.setItem("paidmark-mode", "plain");
    window.history.replaceState(null, "", "/?mode=technical");
    render(
      <ModeProvider>
        <Probe />
      </ModeProvider>,
    );
    expect(screen.getByTestId("mode").textContent).toBe("technical");
  });

  it("withMode keeps the mode on internal links", () => {
    expect(withMode("/?invoice=1008", "technical")).toBe("/?invoice=1008&mode=technical");
    expect(withMode("/", "plain")).toBe("/?mode=plain");
  });
});

it("rounds an amount to cents in Plain mode and shows all of it in Technical", () => {
  const Amounts = () => {
    const money = useAmount();
    return <p data-testid="amounts">{["21396115", "10000000", "49999", "-15000000", "0"].map((a) => money(a)).join(" ")}</p>;
  };
  const show = (mode: string) => {
    window.localStorage.setItem("paidmark-mode", mode);
    const { unmount } = render(<ModeProvider><Amounts /></ModeProvider>);
    const text = screen.getByTestId("amounts").textContent;
    unmount();
    return text;
  };
  // Less than half a cent is still an amount.
  expect(show("plain")).toBe("2.14 1.00 0.0049999 -1.50 0.00");
  expect(show("technical")).toBe("2.1396115 1.0000000 0.0049999 -1.5000000 0.0000000");
  window.localStorage.removeItem("paidmark-mode");
});
