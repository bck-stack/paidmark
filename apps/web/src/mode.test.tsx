import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { COPY, ModeProvider, useMode, withMode } from "./mode";

const DASHES = new RegExp(`[${String.fromCharCode(0x2014)}${String.fromCharCode(0x2013)}]`);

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
  it("leads with the payment that opens the file, and says that a wrong payment comes back and one euro is one EURC", () => {
    expect(COPY.plain.heroTitle).toBe("Your client pays. The file opens.");
    expect(COPY.plain.heroSubtitle).toMatch(/That one payment reaches you and opens the file, or neither happens/);
    const points = COPY.plain.heroPoints.flat().join(" ");
    expect(points).toMatch(/One euro is one EURC, or the client pays USDC at today's rate/);
    expect(points).toMatch(/above the amount returns in the same transaction/);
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

  it("contains no em or en dash in any copy string", () => {
    const all = [...strings(COPY.plain), ...strings(COPY.technical)];
    expect(all.length).toBeGreaterThan(40);
    expect(all.filter((s) => DASHES.test(s))).toEqual([]);
  });

  it("no web source file contains an em or en dash", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx|css)$/.test(name)) files.push(full);
      }
    };
    walk(join(process.cwd(), "src"));
    expect(files.length).toBeGreaterThan(20);
    expect(files.filter((f) => DASHES.test(readFileSync(f, "utf8")))).toEqual([]);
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
