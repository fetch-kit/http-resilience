import { TimeoutError as FfetchTimeoutError } from "@fetchkit/ffetch";
import { beforeEach, describe, expect, vi } from "vitest";
import { attemptTimeoutAdapters } from "../../src/adapters/attempt-timeout.js";
import { readBody } from "../../src/adapters/types.js";
import type { RequestClient } from "../../src/adapters/types.js";
import type { Step } from "../../src/harness/scripted-fetch.js";
import { expectAttemptTimeout, expectTimeout } from "../contracts.js";
import { clientFor, fakeTime, observe, transport } from "../helpers.js";
import type { Outcome } from "../helpers.js";
import { matrixIt } from "../matrix.js";

type Fixture = ReturnType<typeof transport>;

function timeline(fixture: Fixture) {
  const at = (type: string) => new Map(fixture.trace.events
    .filter(event => event.type === type).map(event => [event.attempt, event.atMs]));
  return { starts: at("attempt:start"), aborts: at("attempt:abort") };
}

async function settle<T>(result: { outcome?: Outcome<T> }, limitMs = 1_000) {
  for (let elapsed = 1; elapsed <= limitMs; elapsed++) {
    await vi.advanceTimersByTimeAsync(1);
    if (result.outcome) return elapsed;
  }
  return undefined;
}

async function expectHealthyFollowup(client: RequestClient, fixture: Fixture) {
  const followup = observe(client("https://example.test/healthy"));
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(followup.outcome?.ok, "Same client must accept a healthy follow-up").toBe(true);
  if (followup.outcome?.ok) expect(await readBody(followup.outcome.value)).toBe("healthy");
  expect.soft(fixture.pendingTimers, "No leftover transport timers").toBe(0);
}

const hang = { type: "hang" } as const;
const healthy = { type: "response", body: "healthy" } as const;

describe.each(attemptTimeoutAdapters)("$name: per-attempt timeout", adapter => {
  beforeEach(fakeTime);

  matrixIt("retry-attempt-timeout-recovery", adapter.name, async () => {
    const fixture = transport(adapter.name + "-retry-attempt-timeout-recovery", [hang, healthy, healthy]);
    const client = await clientFor(adapter, fixture.fetch, { attemptTimeoutMs: 50, retries: 1, delayMs: 20 });
    const result = observe(client("https://example.test/attempt-timeout"));
    await settle(result);
    const outcome = result.outcome;
    expect(outcome?.ok, "The retry after an attempt timeout must succeed").toBe(true);
    if (outcome?.ok) expect(await readBody(outcome.value)).toBe("healthy");
    const { starts, aborts } = timeline(fixture);
    expect.soft(fixture.attempts, "Exactly one retry").toBe(2);
    expect.soft(aborts.get(1), "First attempt cancelled at its own deadline").toBe(50);
    expect.soft(starts.get(2)! >= 50, "Retry dispatched only after the attempt deadline").toBe(true);
    expect.soft(fixture.activeAttempts, "Timed-out attempt must stop").toBe(0);
    await expectHealthyFollowup(client, fixture);
  });

  matrixIt("retry-attempt-timeout-exhaustion", adapter.name, async () => {
    const fixture = transport(adapter.name + "-retry-attempt-timeout-exhaustion", [hang, hang, hang, healthy]);
    const client = await clientFor(adapter, fixture.fetch, { attemptTimeoutMs: 50, retries: 2, delayMs: 20 });
    const result = observe(client("https://example.test/attempt-timeout"));
    const settledAt = await settle(result);
    const outcome = result.outcome;
    expect(outcome?.ok).toBe(false);
    if (outcome && !outcome.ok) expectAttemptTimeout(adapter.name, outcome.error, 3, 50);
    const { starts, aborts } = timeline(fixture);
    expect.soft(fixture.attempts, "Exactly the configured budget").toBe(3);
    for (const attempt of [1, 2, 3]) {
      expect.soft(aborts.get(attempt), "Attempt " + attempt + " cancelled 50ms after its own dispatch")
        .toBe(starts.get(attempt)! + 50);
    }
    expect.soft(settledAt, "Settle at the final attempt deadline").toBe(aborts.get(3));
    expect.soft(fixture.activeAttempts, "Timed-out attempts must stop").toBe(0);
    await expectHealthyFollowup(client, fixture);
  });
});

describe.each(attemptTimeoutAdapters.filter(adapter => adapter.totalDeadline))("$name: per-attempt timeout under a total deadline", adapter => {
  beforeEach(fakeTime);

  matrixIt("retry-attempt-timeout-total", adapter.name, async () => {
    for (const variant of [
      { attemptTimeoutMs: 50, delayMs: 30, attempts: 2, steps: [hang, hang, healthy, healthy, healthy] as Step[] },
      { attemptTimeoutMs: 60, delayMs: 200, attempts: 1, steps: [hang, healthy, healthy, healthy] as Step[] },
    ]) {
      const label = variant.attempts === 2 ? "second attempt" : "backoff";
      const fixture = transport(adapter.name + "-retry-attempt-timeout-total", variant.steps);
      const client = await clientFor(adapter, fixture.fetch, {
        attemptTimeoutMs: variant.attemptTimeoutMs, totalTimeoutMs: 100, retries: 3, delayMs: variant.delayMs,
      });
      const result = observe(client("https://example.test/attempt-timeout-total"));
      await vi.advanceTimersByTimeAsync(99);
      expect.soft(result.outcome, "Total deadline must not fire early (" + label + ")").toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect.soft(result.outcome, "Total deadline must end the sequence during the " + label).toBeDefined();
      // Checked before advancing: the second attempt's own 50ms timer would otherwise cancel it at 130ms.
      expect.soft(fixture.activeAttempts, "Total deadline must stop in-flight work (" + label + ")").toBe(0);
      if (variant.attempts === 2) {
        expect.soft(timeline(fixture).aborts.get(2), "Second attempt cancelled by the total deadline").toBe(100);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      const outcome = result.outcome;
      expect(outcome?.ok).toBe(false);
      if (outcome && !outcome.ok) {
        if (adapter.name === "ffetch") {
          expect((outcome.error as Error).constructor).toBe(FfetchTimeoutError);
          expect((outcome.error as FfetchTimeoutError).timeoutScope).toBe("total");
        } else expectTimeout(adapter.name, outcome.error);
      }
      const { starts, aborts } = timeline(fixture);
      expect.soft(aborts.get(1), "First attempt cancelled at its own deadline (" + label + ")").toBe(variant.attemptTimeoutMs);
      expect.soft(fixture.attempts, "Attempt timeouts retry until the total deadline (" + label + ")").toBe(variant.attempts);
      expect.soft([...starts.values()].every(atMs => atMs < 100), "No dispatch at or after the total deadline").toBe(true);
      expect.soft(fixture.activeAttempts, "Cooperative work must stop (" + label + ")").toBe(0);
      await expectHealthyFollowup(client, fixture);
    }
  });
});

describe.each(attemptTimeoutAdapters.filter(adapter => adapter.hedge))("$name: hedge branches with per-attempt timeouts", adapter => {
  beforeEach(fakeTime);

  matrixIt("hedge-attempt-timeout", adapter.name, async () => {
    const fixture = transport(adapter.name + "-hedge-attempt-timeout", [hang, hang, healthy]);
    const client = await clientFor(adapter, fixture.fetch, { attemptTimeoutMs: 30, retries: 0, delayMs: 0, hedgeDelayMs: 10 });
    const result = observe(client("https://example.test/hedge-attempt-timeout"));
    await vi.advanceTimersByTimeAsync(39);
    expect.soft(result.outcome, "Hedge keeps its own 30ms after launching at 10ms").toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect.soft(result.outcome, "Settle when the last branch deadline expires").toBeDefined();
    await vi.advanceTimersByTimeAsync(500);
    const outcome = result.outcome;
    expect(outcome?.ok).toBe(false);
    if (outcome && !outcome.ok) expectAttemptTimeout(adapter.name, outcome.error, 1, 30);
    const { starts, aborts } = timeline(fixture);
    expect.soft(fixture.attempts, "Primary plus one hedge").toBe(2);
    expect.soft(starts.get(2), "Hedge launched at its delay").toBe(10);
    expect.soft(aborts.get(1), "Primary cancelled at its own deadline").toBe(30);
    expect.soft(aborts.get(2), "Hedge cancelled at its own deadline").toBe(40);
    expect.soft(fixture.activeAttempts, "Every branch must stop").toBe(0);
    await expectHealthyFollowup(client, fixture);
  });
});
