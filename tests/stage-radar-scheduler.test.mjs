import assert from "node:assert/strict";
import test from "node:test";
import scheduler, { isUsCollectionTime } from "../automation/stage-radar-scheduler.mjs";

async function invoke(timestamp, failedWorkflow) {
  const calls = {};
  let noRetry = false;
  let failure;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const workflow = url.split("/").at(-2);
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer mock-token");
    assert.equal(Object.hasOwn(calls, workflow), false);
    const body = JSON.parse(options.body);
    assert.equal(body.ref, "data-validation-mvp");
    calls[workflow] = body.inputs;
    return workflow === failedWorkflow ? { ok: false, status: 503 } : { ok: true, status: 204 };
  };
  try {
    await scheduler.scheduled(
      { scheduledTime: Date.parse(timestamp), noRetry() { noRetry = true; } },
      { GITHUB_TOKEN: "mock-token" },
    );
  } catch (error) {
    failure = error;
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(noRetry, true);
  return { calls, failure };
}

test("US closes dispatch 30 minutes later across DST, early closes and the week boundary", async () => {
  for (const timestamp of [
    "2026-12-28T21:30:00.000Z", // winter Monday, 06:30 KST
    "2026-07-15T20:30:36.000Z", // summer, 05:30 KST
    "2026-11-27T18:30:00.000Z", // day after Thanksgiving, 13:00 close
    "2026-12-24T18:30:00.000Z", // Christmas Eve, 13:00 close
    "2026-11-20T21:30:00.000Z", // Friday close, Saturday KST
    "2027-03-12T21:30:00.000Z", "2027-03-15T20:30:00.000Z", // around the DST change
  ]) {
    const { calls, failure } = await invoke(timestamp);
    assert.equal(failure, undefined);
    assert.deepEqual(calls, { "daily_prices.yml": { scheduled_at: timestamp } }, timestamp);
  }
});

test("The weekly discovery keeps its Monday 07:00 KST dispatch", async () => {
  for (const timestamp of ["2026-12-27T22:00:00.000Z", "2027-01-17T22:00:00.000Z"]) {
    assert.deepEqual((await invoke(timestamp)).calls, { "daily_prices.yml": { scheduled_at: timestamp } });
  }
});

test("Holidays, weekends, other hours and the old weekday slot dispatch nothing", async () => {
  for (const timestamp of [
    "2026-11-26T21:30:00.000Z", // Thanksgiving
    "2026-12-25T21:30:00.000Z", // Christmas
    "2027-01-01T21:30:00.000Z", // New Year
    "2026-11-27T21:30:00.000Z", // after an early close the regular time is not used
    "2026-12-28T18:30:00.000Z", // no early close
    "2026-12-28T20:30:00.000Z", // summer time slot in winter
    "2026-07-15T21:30:00.000Z", // winter time slot in summer
    "2026-12-26T21:30:00.000Z", "2026-12-28T22:00:00.000Z", "2026-12-26T22:00:00.000Z",
    "2026-12-28T21:31:00.000Z",
  ]) {
    const { calls, failure } = await invoke(timestamp);
    assert.equal(failure, undefined);
    assert.deepEqual(calls, {}, timestamp);
  }
  assert.equal(isUsCollectionTime(new Date("2028-01-03T21:30:00Z")), true);
  assert.equal(isUsCollectionTime(new Date("2027-12-31T21:30:00Z")), true);
});

test("Local and crypto closes use distinct schedules and weekdays", async () => {
  for (const [hour, minute, workflow] of [
    ["00", "15", "crypto_prices.yml"],
    ["07", "30", "korea_prices.yml"],
    ["08", "30", "japan_candidate_prices.yml"],
    ["09", "30", "china_candidate_prices.yml"],
  ]) {
    for (const day of [21, 22, 23, 24, 25, 26, 27]) {
      const timestamp = `2026-11-${day}T${hour}:${minute}:42.000Z`;
      const { calls, failure } = await invoke(timestamp);
      assert.equal(failure, undefined);
      assert.deepEqual(calls, day >= 23 || hour === "00"
        ? { [workflow]: { scheduled_at: timestamp } } : {});
    }
  }
});

test("Sunday 09:30 KST dispatches only the weekly market-cap collection", async () => {
  const timestamp = "2026-12-13T00:30:00.000Z";
  const { calls, failure } = await invoke(timestamp);
  assert.equal(failure, undefined);
  assert.deepEqual(calls, { "market_caps.yml": { scheduled_at: timestamp } });
  for (const other of ["2026-12-14T00:30:00.000Z", "2026-12-13T00:31:00.000Z", "2026-12-12T00:30:00.000Z",
    "2026-12-13T01:30:00.000Z"]) {
    assert.deepEqual((await invoke(other)).calls, {});
  }
});

test("A dispatch failure identifies its workflow and does not request other jobs", async () => {
  const timestamp = "2026-11-23T21:30:00.000Z";
  const { calls, failure } = await invoke(timestamp, "daily_prices.yml");
  assert.deepEqual(calls, { "daily_prices.yml": { scheduled_at: timestamp } });
  assert.match(failure.message, /daily_prices\.yml.*503/);
});
