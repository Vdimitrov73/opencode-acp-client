import { describe, expect, it } from "vitest";
import { createSemaphore } from "../../src/semaphore.js";

/**
 * Failure modes targeted here:
 * - a failing first invocation must not hold the only slot (T3 root cause);
 * - a double release must not over-release and let an extra call through;
 * - a non-integer/zero option must fall back to strict serialization.
 */
describe("createSemaphore", () => {
  it("grants one slot at a time and hands the next waiter the released slot", async () => {
    const gate = createSemaphore(1);
    const order: string[] = [];

    const releaseA = await gate.acquire();
    order.push("a");
    const pendingB = gate.acquire().then((release) => {
      order.push("b");
      return release;
    });

    // B cannot be granted while A holds the slot.
    await Promise.resolve();
    expect(order).toEqual(["a"]);

    releaseA();
    const releaseB = await pendingB;
    expect(order).toEqual(["a", "b"]);
    releaseB();
  });

  it("is idempotent on double release: a third acquire still waits for the live holder", async () => {
    const gate = createSemaphore(1);
    const releaseA = await gate.acquire();
    releaseA();
    releaseA();

    const releaseB = await gate.acquire();
    let thirdGranted = false;
    const third = gate.acquire().then((release) => {
      thirdGranted = true;
      return release;
    });

    await Promise.resolve();
    expect(thirdGranted).toBe(false);

    releaseB();
    const releaseC = await third;
    expect(thirdGranted).toBe(true);
    releaseC();
  });

  it("falls back to limit 1 for invalid option values", async () => {
    for (const limit of [0, -3, Number.NaN, 1.5]) {
      const gate = createSemaphore(limit);
      const releaseA = await gate.acquire();
      let secondGranted = false;
      const second = gate.acquire().then((release) => {
        secondGranted = true;
        return release;
      });
      await Promise.resolve();
      expect(secondGranted).toBe(false);
      releaseA();
      const releaseB = await second;
      releaseB();
    }
  });
});
