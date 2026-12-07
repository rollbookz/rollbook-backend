import { describe, expect, it } from "vitest";
import { PollLoop } from "../src/loop.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("PollLoop", () => {
  it("waits for the pass in progress and does not schedule another", async () => {
    let passes = 0;
    let finished = 0;
    const loop = new PollLoop(async () => {
      passes++;
      await sleep(50);
      finished++;
    }, 1);
    loop.start();
    await sleep(10); // first pass is now in flight
    await loop.stop();
    expect(finished).toBe(passes); // stop() resolved only after the pass ended
    await sleep(30);
    expect(passes).toBe(1); // and no pass started afterwards
  });

  it("keeps running after a pass throws, and can be restarted", async () => {
    let calls = 0;
    const loop = new PollLoop(async () => {
      calls++;
      throw new Error("boom");
    }, 1);
    loop.start();
    await sleep(30);
    await loop.stop();
    const afterStop = calls;
    expect(afterStop).toBeGreaterThan(1);
    loop.start();
    await sleep(10);
    await loop.stop();
    expect(calls).toBeGreaterThan(afterStop);
  });
});
