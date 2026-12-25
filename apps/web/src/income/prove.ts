import { encodeProof, type Groth16Proof } from "@paidmark/sdk/income";

const FILES = ["/zk/income.wasm", "/zk/income.zkey"] as const;
let files: Promise<ArrayBuffer[]> | null = null;

/** The circuit and its proving key, about 11 MB together. Fetched once, when somebody is about to make a proof. */
export function loadProver(): Promise<ArrayBuffer[]> {
  files ??= Promise.all(
    FILES.map(async (f) => {
      const res = await fetch(f);
      if (!res.ok) throw new Error(`The prover did not load (${res.status}). Try again.`);
      return res.arrayBuffer();
    }),
  );
  files.catch(() => (files = null));
  return files;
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
