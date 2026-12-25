import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { keepPacked, packedParcel } from "./parcelStore";
import { loadWallet, saveWallet, type WalletRecord } from "./wallet";

const HASH = "ab".repeat(32);
const PACKED = Uint8Array.of(1, 2, 3);
const wallet = { meta: { accountAddress: "CSTUDIO" } } as unknown as WalletRecord;

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  
});

describe("the browser's database", () => {
  it("keeps a delivery in a browser that already holds an account", async () => {
    await saveWallet(wallet);
    await keepPacked(HASH, PACKED);
    expect(Array.from((await packedParcel(HASH)) ?? [])).toEqual([1, 2, 3]);
    expect((await loadWallet())?.meta.accountAddress).toBe("CSTUDIO");
  });

  it("keeps an account in a browser that already holds a delivery", async () => {
    await keepPacked(HASH, PACKED);
    await saveWallet(wallet);
    expect((await loadWallet())?.meta.accountAddress).toBe("CSTUDIO");
    await keepPacked(HASH, null);
    expect(await packedParcel(HASH)).toBeNull();
  });

  it("adds the missing store to a database of the first version and keeps what is in it", async () => {
    await new Promise<void>((resolve, reject) => {
      const old = indexedDB.open("paidmark", 1);
      old.onupgradeneeded = () => old.result.createObjectStore("wallet").put(wallet, "primary");
      old.onsuccess = () => (old.result.close(), resolve());
      old.onerror = () => reject(old.error);
    });
    await keepPacked(HASH, PACKED);
    expect(Array.from((await packedParcel(HASH)) ?? [])).toEqual([1, 2, 3]);
    expect((await loadWallet())?.meta.accountAddress).toBe("CSTUDIO");
  });
});
