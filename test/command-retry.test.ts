process.env.GOODWE_SEMS_ACCOUNT ??= "test-account";
process.env.GOODWE_SEMS_PASSWORD ??= "test-password";
process.env.GOODWE_STATION_ID ??= "test-station";
process.env.TESLA_CLIENT_ID ??= "test-client";
process.env.TESLA_CLIENT_SECRET ??= "test-secret";
process.env.TESLA_REFRESH_TOKEN ??= "test-refresh";
process.env.TESLA_VEHICLE_TAG ??= "5YJ3TESTVIN000001";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

const {
  isTransientVehicleCommandError,
  isTransientVehicleCommandReason,
  withTransientVehicleCommandRetry,
} = await import("../src/tesla/commandRetry.ts");
const { TeslaApiError } = await import("../src/tesla/client.ts");

describe("isTransientVehicleCommandReason", () => {
  it("recognizes could_not_wake_buses", () => {
    assert.equal(isTransientVehicleCommandReason("could_not_wake_buses"), true);
    assert.equal(isTransientVehicleCommandReason("COULD_NOT_WAKE_BUSES"), true);
    assert.equal(isTransientVehicleCommandReason("timeout"), false);
  });
});

describe("withTransientVehicleCommandRetry", () => {
  it("succeeds when the second attempt accepts the command", async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    await withTransientVehicleCommandRetry(
      "charge_stop",
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TeslaApiError("Tesla rejected charge_stop: could_not_wake_buses", 200);
        }
      },
      { delaysMs: [5, 5, 5], sleep: async (ms) => { sleeps.push(ms); } }
    );
    assert.equal(attempts, 2);
    assert.deepEqual(sleeps, [5]);
  });

  it("rethrows after max retries for transient rejections", async () => {
    let attempts = 0;
    await assert.rejects(
      () =>
        withTransientVehicleCommandRetry(
          "charge_start",
          async () => {
            attempts += 1;
            throw new TeslaApiError("Tesla rejected charge_start: could_not_wake_buses", 200);
          },
          { delaysMs: [1, 1, 1], sleep: async () => {} }
        ),
      (err: unknown) => {
        assert.ok(err instanceof TeslaApiError);
        assert.match(err.message, /could_not_wake_buses/);
        return true;
      }
    );
    assert.equal(attempts, 4, "one initial attempt plus three retries");
  });

  it("does not retry non-transient command rejections", async () => {
    let attempts = 0;
    await assert.rejects(
      () =>
        withTransientVehicleCommandRetry(
          "charge_stop",
          async () => {
            attempts += 1;
            throw new TeslaApiError("Tesla rejected charge_stop: timeout", 200);
          },
          { delaysMs: [1, 1, 1], sleep: async () => {} }
        ),
      /timeout/
    );
    assert.equal(attempts, 1);
  });

  it("classifies transient errors only for charge commands", () => {
    const err = new TeslaApiError("Tesla rejected set_charge_limit: could_not_wake_buses", 200);
    assert.equal(isTransientVehicleCommandError("charge_stop", err), true);
    assert.equal(isTransientVehicleCommandError("set_charge_limit", err), false);
  });
});

describe("mocked Tesla client charge_stop", () => {
  it("succeeds on the second attempt without wake_up", async () => {
    let stops = 0;
    let wakeUps = 0;
    const tesla = {
      async stopCharging() {
        stops += 1;
        if (stops === 1) {
          throw new TeslaApiError("Tesla rejected charge_stop: could_not_wake_buses", 200);
        }
      },
      async wakeUp() {
        wakeUps += 1;
      },
    };

    await withTransientVehicleCommandRetry("charge_stop", () => tesla.stopCharging(), {
      delaysMs: [0],
      sleep: async () => {},
    });

    assert.equal(stops, 2);
    assert.equal(wakeUps, 0);
  });

  it("gives up after max retries without wake_up", async () => {
    let stops = 0;
    let wakeUps = 0;
    const tesla = {
      async stopCharging() {
        stops += 1;
        throw new TeslaApiError("Tesla rejected charge_stop: could_not_wake_buses", 200);
      },
      async wakeUp() {
        wakeUps += 1;
      },
    };

    await assert.rejects(
      () =>
        withTransientVehicleCommandRetry("charge_stop", () => tesla.stopCharging(), {
          delaysMs: [0, 0, 0],
          sleep: async () => {},
        }),
      /could_not_wake_buses/
    );
    assert.equal(stops, 4);
    assert.equal(wakeUps, 0);
  });
});