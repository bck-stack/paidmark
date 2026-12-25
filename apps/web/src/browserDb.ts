/**
 * The one IndexedDB of this app. The account and the packed deliveries share
 * it, so both stores are made in the same place: a database opened by one of
 * them alone would lack the store of the other.
 */
const NAME = "paidmark";
/** 1 had only the store of whichever part opened it first. */
const VERSION = 2;
const STORES = ["wallet", "parcels"] as const;
export type StoreName = (typeof STORES)[number];

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("this browser keeps no files"));
    const req = indexedDB.open(NAME, VERSION);
    req.onupgradeneeded = () => {
      for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    };
    req.onsuccess = () => {
      // Another tab with a newer version of the page must be able to upgrade.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error ?? new Error("this browser keeps no files"));
    // An old tab still holds the previous version open.
    req.onblocked = () => reject(new Error("Paidmark is open in another tab with an older version. Close that tab and try again."));
  });
}

/** Runs one request in a transaction of its own; every failure rejects, none leaves the caller waiting. */
export async function inStore<T>(store: StoreName, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(store, mode);
      const req = run(t.objectStore(store));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error ?? new Error("the browser's storage failed"));
      t.onabort = () => reject(t.error ?? new Error("the browser's storage failed"));
    });
  } finally {
    db.close();
  }
}
