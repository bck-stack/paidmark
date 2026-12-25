import { Keypair } from "@paidmark/sdk";
import { expect, it } from "vitest";
import { Lanes } from "../src/lanes.js";

/** Jobs that end when the test says so, and what is running at each moment. */
function bench(lanes: Lanes) {
  const running: { name: string; source: string; end: (fail?: Error) => void }[] = [];
  const start = (name: string, key = name) =>
    lanes.run(key, (source) => new Promise<string>((ok, no) => {
      const job = { name, source: source.publicKey(), end: (fail?: Error) => (running.splice(running.indexOf(job), 1), fail ? no(fail) : ok(name)) };
      running.push(job);
    }));
  const settle = () => new Promise((r) => setImmediate(r));
  return { running, start, settle, end: async (name: string, fail?: Error) => (running.find((j) => j.name === name)!.end(fail), settle()) };
}
const names = (b: ReturnType<typeof bench>) => b.running.map((j) => j.name);
const never = () => Promise.reject(new Error("not expected"));

it("two payments travel at the same time, each from an account of its own", async () => {
  const lanes = new Lanes(never);
  const b = bench(lanes);
  lanes.add(Keypair.random());
  lanes.add(Keypair.random());
  void b.start("a");
  void b.start("b");
  void b.start("c");
  await b.settle();
  expect(names(b)).toEqual(["a", "b"]);
  expect(new Set(b.running.map((j) => j.source)).size).toBe(2);
  await b.end("a");
  expect(names(b)).toEqual(["b", "c"]);
});

it("the steps of one invoice keep their order, also after one of them failed", async () => {
  const lanes = new Lanes(never);
  const b = bench(lanes);
  for (let i = 0; i < 3; i++) lanes.add(Keypair.random());
  const pay = b.start("pay", "invoice 7");
  const approve = b.start("approve", "invoice 7");
  void b.start("other", "invoice 8");
  await b.settle();
  expect(names(b)).toEqual(["pay", "other"]);
  const failed = expect(pay).rejects.toThrow("refused");
  await b.end("pay", new Error("refused"));
  await failed;
  expect(names(b)).toEqual(["other", "approve"]);
  await b.end("approve");
  await expect(approve).resolves.toBe("approve");
});

it("a failed payment gives its lane back, and without lanes the single account carries the job", async () => {
  const only = Keypair.random();
  const lanes = new Lanes((job) => job(only));
  expect(await lanes.run("x", async (s) => s.publicKey())).toBe(only.publicKey());
  const lane = Keypair.random();
  lanes.add(lane);
  await expect(lanes.run("x", never)).rejects.toThrow("not expected");
  expect(await lanes.run("x", async (s) => s.publicKey())).toBe(lane.publicKey());
});
