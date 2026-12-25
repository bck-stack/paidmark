import { cleanup, render, waitFor } from "@testing-library/react";
import { makeParcel, parcelHash, sampleKeys, type Parcel } from "@paidmark/sdk/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { useKeyKeeper } from "./keyKeeper";
import { keepPending, keptKeys } from "./parcelStore";

const chain = vi.hoisted(() => ({ awardState: vi.fn() }));
vi.mock("@paidmark/sdk/rescue", () => ({ ...chain, PaidmarkStellar: class {} }));

const Keeper = () => (useKeyKeeper(), null);
let parcel: Parcel & { keyHex: string };

beforeEach(async () => {
  localStorage.clear();
  const bytes = (t: string) => new TextEncoder().encode(t);
  parcel = await makeParcel({ escrow: "CESCROW", invoice: 7, milestone: 0, name: "a.txt", type: "text/plain", file: bytes("the work"), samples: { grid: null, type: "text/plain", labels: ["1", "2"], parts: [bytes("the "), bytes("work")] }, linkSecret: "s".repeat(24), keyAt: "studio" });
  keepPending("CESCROW", 7, 0, { hash: await parcelHash(parcel.slip), keyHex: parcel.keyHex, slip: parcel.slip, preview: null, sent: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const spies = () => ({ sample: vi.spyOn(api, "giveSampleKeys").mockResolvedValue({ taken: true }), file: vi.spyOn(api, "giveFileKey").mockResolvedValue({ taken: true }) });

it("answers a chosen sample with the keys of that sample alone while the contract has set nothing aside", async () => {
  chain.awardState.mockResolvedValue("locked");
  vi.spyOn(api, "parcels").mockResolvedValue({ parcels: [{ milestone: 0, locked: false, samples: { opened: [], waiting: [1], left: 4 } } as never] });
  const given = spies();
  render(<Keeper />);
  await waitFor(() => expect(given.sample).toHaveBeenCalledWith(7, 0, 1, sampleKeys(parcel.slip, parcel.keyHex, 1)));
  expect(given.file).not.toHaveBeenCalled();
  expect(keptKeys()).toHaveLength(1);
});

it("gives the file key once the contract itself says that the money is set aside, and is done then", async () => {
  chain.awardState.mockResolvedValue("awarded");
  const given = spies();
  render(<Keeper />);
  await waitFor(() => expect(given.file).toHaveBeenCalledWith(7, 0, parcel.keyHex));
  await waitFor(() => expect(keptKeys()).toEqual([]));
});

it("keeps the key to itself when the milestone ended without an approval, and asks again after a failure", async () => {
  chain.awardState.mockResolvedValue("over");
  const given = spies();
  render(<Keeper />);
  await waitFor(() => expect(keptKeys()).toEqual([]));
  expect(given.file).not.toHaveBeenCalled();
  cleanup();

  keepPending("CESCROW", 7, 0, { hash: "h", keyHex: parcel.keyHex, slip: parcel.slip, preview: null, sent: true });
  chain.awardState.mockRejectedValue(new Error("the network is down"));
  const before = chain.awardState.mock.calls.length;
  render(<Keeper />);
  await waitFor(() => expect(chain.awardState.mock.calls.length).toBeGreaterThan(before));
  expect(keptKeys()).toHaveLength(1);
});
