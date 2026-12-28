import { afterEach, describe, expect, it } from "vitest";

import { ApprovalBusyError, resetApprovalQueueForTests, serialized } from "./approvalQueue";

/** A decision the test ends by hand, with the `release` it was given. */
function decision<T>() {
  let end: (value: T) => void = () => {};
  let fail: (error: unknown) => void = () => {};
  let release: () => void = () => {};
  let started = false;
  const decide = (given: () => void) => {
    started = true;
    release = given;
    return new Promise<T>((resolve, reject) => {
      end = resolve;
      fail = reject;
    });
  };
  return { decide, end: (value: T) => end(value), fail: (error: unknown) => fail(error), release: () => release(), started: () => started };
}

/** Lets every promise already settled run its handlers. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  resetApprovalQueueForTests();
});

describe("one approval decision at a time for each key", () => {
  it("starts the next decision on a key only once the earlier one ended", async () => {
    const first = decision<string>();
    const second = decision<string>();
    const one = serialized("key", first.decide);
    const two = serialized("key", second.decide);
    await settle();
    expect([first.started(), second.started()]).toEqual([true, false]);
    first.end("first");
    expect(await one).toBe("first");
    await settle();
    expect(second.started()).toBe(true);
    second.end("second");
    expect(await two).toBe("second");
  });

  it("runs decisions on other keys at once", async () => {
    const first = decision<string>();
    const other = decision<string>();
    void serialized("key", first.decide);
    void serialized("other", other.decide);
    await settle();
    expect([first.started(), other.started()]).toEqual([true, true]);
  });

  it("starts the next decision once the earlier one lets the key go, while it still runs", async () => {
    const first = decision<string>();
    const second = decision<string>();
    void serialized("key", first.decide);
    void serialized("key", second.decide);
    await settle();
    first.release();
    await settle();
    expect(second.started()).toBe(true);
  });

  it("frees the key when a decision fails before letting it go", async () => {
    const first = decision<string>();
    const second = decision<string>();
    const one = serialized("key", first.decide);
    void serialized("key", second.decide);
    await settle();
    first.fail(new Error("declined"));
    await expect(one).rejects.toThrow("declined");
    await settle();
    expect(second.started()).toBe(true);
  });

  it("gives its caller the failure of a decision that let the key go and then failed, and holds nothing back", async () => {
    const first = decision<string>();
    const second = decision<string>();
    const third = decision<string>();
    const one = serialized("key", first.decide);
    void serialized("key", second.decide);
    await settle();
    first.release();
    first.fail(new Error("reverted"));
    await expect(one).rejects.toThrow("reverted");
    second.end("second");
    void serialized("key", third.decide);
    await settle();
    expect(third.started()).toBe(true);
  });

  it("lets a release twice count once", async () => {
    const first = decision<string>();
    const second = decision<string>();
    const third = decision<string>();
    void serialized("key", first.decide);
    void serialized("key", second.decide);
    void serialized("key", third.decide);
    await settle();
    first.release();
    first.release();
    await settle();
    // The second runs; the third still waits for it.
    expect([second.started(), third.started()]).toEqual([true, false]);
    second.release();
    await settle();
    expect(third.started()).toBe(true);
  });

  it("gives up unsent behind one that doesn't end, and keeps the decisions after it behind that one too", async () => {
    const stuck = decision<string>();
    const gives = decision<string>();
    const after = decision<string>();
    void serialized("key", stuck.decide);
    const busy = serialized("key", gives.decide, 20);
    void serialized("key", after.decide);
    await expect(busy).rejects.toBeInstanceOf(ApprovalBusyError);
    expect(gives.started()).toBe(false);
    await settle();
    expect(after.started()).toBe(false);
    stuck.end("done");
    await settle();
    expect(after.started()).toBe(true);
  });

  it("gives a decision queued with a wait the time from when it queued, after an earlier one let the key go", async () => {
    const first = decision<string>();
    const second = decision<string>();
    const third = decision<string>();
    void serialized("key", first.decide);
    void serialized("key", second.decide);
    // The first decision starts in a microtask: its release exists only once it runs.
    await settle();
    first.release();
    await settle();
    expect(second.started()).toBe(true);
    // The second runs and holds the key; the third waits for it, and gives up after its own wait.
    const busy = serialized("key", third.decide, 20);
    await expect(busy).rejects.toBeInstanceOf(ApprovalBusyError);
    expect(third.started()).toBe(false);
    second.end("second");
  });
});
