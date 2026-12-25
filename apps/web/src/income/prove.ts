import { encodeProof, type Groth16Proof } from "@paidmark/sdk/income";

/** Filled in by the build: address and size of the circuit and its proving key. */
declare const __PROVER_FILES__: { url: string; size: number }[];

let files: Promise<ArrayBuffer[]> | null = null;
let loaded = 0;
const watchers = new Set<(part: number) => void>();

async function load(url: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`The prover did not load (${res.status}). Try again.`);
  const total = __PROVER_FILES__.reduce((n, f) => n + f.size, 0);
  const counted = res.body.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, out) {
        loaded += chunk.length;
        for (const w of watchers) w(Math.min(1, loaded / total));
        out.enqueue(chunk);
      },
    }),
  );
  return new Response(counted).arrayBuffer();
}

/** The circuit and its proving key, 12 MB and half of that on the way. Fetched once; `onPart` hears how much is here, from 0 to 1. */
export function loadProver(onPart?: (part: number) => void): Promise<ArrayBuffer[]> {
  if (onPart) watchers.add(onPart);
  if (!files) {
    loaded = 0;
    files = Promise.all(__PROVER_FILES__.map((f) => load(f.url)));
    files.catch(() => (files = null));
  }
  return files.finally(() => onPart && watchers.delete(onPart));
}

/** Starts the download while the visitor still fills in the form, unless the device asks to save data. */
export function preloadProver(): void {
  if (!(navigator as { connection?: { saveData?: boolean } }).connection?.saveData) loadProver().catch(() => undefined);
}

/** Makes the proof in this browser. */
export async function proveIncome(inputs: Record<string, string | string[]>): Promise<{ a: string; b: string; c: string }> {
  const [circuit, key] = await loadProver();
  const worker = new Worker(new URL("./prover.worker.ts", import.meta.url), { type: "module", name: "income-prover" });
  try {
    const proof = await new Promise<Groth16Proof>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<{ proof?: Groth16Proof; error?: string }>) => (e.data.proof ? resolve(e.data.proof) : reject(new Error(e.data.error)));
      worker.onerror = (e) => reject(new Error(e.message || "The prover stopped."));
      worker.postMessage({ inputs, circuit, key });
    });
    return encodeProof(proof);
  } finally {
    worker.terminate();
  }
}
