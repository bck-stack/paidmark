import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PayrollBatch } from "./PayrollBatch";
import type { AppState } from "../api";

const quoteMock = vi.fn();
const createInvoiceMock = vi.fn();

vi.mock("../api", async () => {
  const actual = await vi.importActual<typeof import("../api")>("../api");
  return {
    ...actual,
    api: {
      ...actual.api,
      quote: (...args: unknown[]) => quoteMock(...args),
      createInvoice: (...args: unknown[]) => createInvoiceMock(...args),
    },
  };
});

const CONTRACTOR = "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M";
const PAYER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OPS = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2L2";
const TAX = "GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC52T";
const ESCROW = "CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2";

const fakeState = {
  deployment: {
    contracts: { escrow: { contractId: ESCROW } },
    accounts: {
      externalPayer: PAYER,
      contractorPasskeyAccount: CONTRACTOR,
    },
  },
  demoStudio: {
    contractor: CONTRACTOR,
    studioOps: OPS,
    taxVault: TAX,
  },
} as unknown as AppState;

beforeEach(() => {
  quoteMock.mockReset();
  createInvoiceMock.mockReset();
  quoteMock.mockResolvedValue({
    invoice_currency: "EUR",
    pay_symbol: "USDC",
    invoice_amount_e7: "240000000",
    invoice_usd_e7: "256800000",
    invoice_price_e7: "10700000",
    pay_usd_e7: "10000000",
    fx_rate_e7: "10700000",
    pay_amount_stroops: "256800000",
    oracle_timestamp: "1797949689",
    ledger_sequence: 100,
    cpuInstructions: 1_000_000,
  });
});

afterEach(() => {
  cleanup();
});

describe("PayrollBatch", () => {
  it("defaults to USDC, renders Add contractor as a bordered button, and clearly marks selected currency", () => {
    render(<PayrollBatch state={fakeState} onCreated={() => {}} />);

    const usdcBtn = screen.getByRole("button", { name: "USDC" });
    expect(usdcBtn.getAttribute("aria-pressed")).toBe("true");
    expect(usdcBtn.className).toContain("bg-ink");

    const eurBtn = screen.getByRole("button", { name: "EUR" });
    expect(eurBtn.getAttribute("aria-pressed")).toBe("true");
    expect(eurBtn.className).toContain("bg-ink");

    const addBtn = screen.getByRole("button", { name: "Add contractor" });
    expect(addBtn.className).not.toContain("border-transparent");
    expect(addBtn.className).toContain("border-line");

    fireEvent.click(screen.getByTestId("load-payroll-preset"));
    expect(screen.getByRole("button", { name: "USDC" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows created vs remaining rows when creation stops mid-batch and retries only remaining rows", async () => {
    let nextId = 2001;
    let failOnce = true;
    createInvoiceMock.mockImplementation(async (req: { reference: string }) => {
      if (req.reference.includes("Kenji") && failOnce) {
        failOnce = false;
        throw new Error("network timeout");
      }
      const id = nextId++;
      return {
        invoiceId: id,
        muxedAddress: `M${"A".repeat(68)}`,
        txHash: "aa".repeat(32),
        quote: { pay_amount_stroops: "100000000" },
      };
    });

    const onCreated = vi.fn();
    render(<PayrollBatch state={fakeState} onCreated={onCreated} />);
    fireEvent.click(screen.getByTestId("load-payroll-preset"));
    fireEvent.click(screen.getByTestId("create-batch"));

    await waitFor(() => {
      expect(screen.getByTestId("payroll-row-status-0").textContent).toContain("#2001");
      expect(screen.getByTestId("payroll-row-status-1").textContent).toContain("Failed");
      expect(screen.getByTestId("payroll-row-status-2").textContent).toContain("Pending");
    });
    expect(createInvoiceMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("create-batch").textContent).toContain("Retry");

    fireEvent.click(screen.getByTestId("create-batch"));

    await waitFor(() => {
      expect(screen.getByTestId("payroll-row-status-0").textContent).toContain("#2001");
      expect(screen.getByTestId("payroll-row-status-1").textContent).toContain("#2002");
      expect(screen.getByTestId("payroll-row-status-2").textContent).toContain("#2003");
    });

    // Row 0 (Elena) must NOT be created a second time.
    const refs = createInvoiceMock.mock.calls.map((c) => (c[0] as { reference: string }).reference);
    expect(refs).toEqual([
      "Payroll: Elena K. - Berlin",
      "Payroll: Kenji T. - Tokyo",
      "Payroll: Kenji T. - Tokyo",
      "Payroll: Maya R. - Toronto",
    ]);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("allows up to the measured 25-row batch cap and disables Add contractor at 25", () => {
    render(<PayrollBatch state={fakeState} onCreated={() => {}} />);
    const addBtn = screen.getByTestId("add-contractor") as HTMLButtonElement;
    for (let i = 0; i < 25; i++) {
      expect(addBtn.disabled).toBe(false);
      fireEvent.click(addBtn);
    }
    expect(addBtn.disabled).toBe(true);
    expect(screen.getByTestId("payroll-batch").textContent).toContain("Up to 25 contractors at a time");
  });

  it("accepts comma decimal amounts such as 10,5 without turning 1,000 into 1", () => {
    render(<PayrollBatch state={fakeState} onCreated={() => {}} />);
    fireEvent.click(screen.getByTestId("load-payroll-preset"));
    const input = screen.getByDisplayValue("10");
    fireEvent.change(input, { target: { value: "1,000" } });
    expect((screen.getByTestId("create-batch") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "10,5" } });
    expect(screen.getByTestId("payroll-batch").textContent).not.toContain("positive amount required");
    expect((screen.getByTestId("create-batch") as HTMLButtonElement).disabled).toBe(false);
  });
});
