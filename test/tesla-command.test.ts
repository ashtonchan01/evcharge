process.env.GOODWE_SEMS_ACCOUNT ??= "test-account";
process.env.GOODWE_SEMS_PASSWORD ??= "test-password";
process.env.GOODWE_STATION_ID ??= "test-station";
process.env.TESLA_CLIENT_ID ??= "test-client";
process.env.TESLA_CLIENT_SECRET ??= "test-secret";
process.env.TESLA_REFRESH_TOKEN ??= "test-refresh";
process.env.TESLA_VEHICLE_TAG ??= "5YJ3TESTVIN000001";
process.env.TESLA_COMMAND_FAILURE_BACKOFF_MS ??= "0";
process.env.QUIET_HOURS_START ??= "";
process.env.QUIET_HOURS_END ??= "";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateTeslaCommandResult } from "../src/tesla/commandResult.ts";

const { TeslaApiError, TeslaFleetClient } = await import("../src/tesla/client.ts");

function fleetClientWithCommandBody(body: unknown): InstanceType<typeof TeslaFleetClient> {
  const client = new TeslaFleetClient(
    "https://fleet-api.test",
    "client",
    "secret",
    "refresh",
    "5YJ3TESTVIN000001"
  );
  const internal = client as InstanceType<typeof TeslaFleetClient> & {
    accessToken: string;
    command: (name: string) => Promise<unknown>;
  };
  internal.accessToken = "token";
  internal.command = async () => body;
  return client;
}

describe("evaluateTeslaCommandResult", () => {
  it("treats not_charging and charging reasons as idempotent success", () => {
    assert.deepEqual(
      evaluateTeslaCommandResult("charge_stop", { response: { result: false, reason: "not_charging" } }),
      { accepted: true, idempotentReason: "not_charging" }
    );
    assert.deepEqual(
      evaluateTeslaCommandResult("charge_start", { response: { result: false, reason: "charging" } }),
      { accepted: true, idempotentReason: "charging" }
    );
    assert.deepEqual(
      evaluateTeslaCommandResult("charge_start", { response: { result: false, reason: "IS_CHARGING" } }),
      { accepted: true, idempotentReason: "IS_CHARGING" }
    );
    assert.deepEqual(
      evaluateTeslaCommandResult("set_charging_amps", { response: { result: false, reason: "requested" } }),
      { accepted: true, idempotentReason: "requested" }
    );
  });

  it("surfaces real rejections", () => {
    const outcome = evaluateTeslaCommandResult("charge_stop", {
      response: { result: false, reason: "timeout" },
    });
    assert.equal(outcome.accepted, false);
    if (!outcome.accepted) assert.match(outcome.failure, /timeout/);
  });
});

describe("TeslaFleetClient charge commands", () => {
  it("throws TeslaApiError on HTTP 200 command rejections", async () => {
    const reject = { response: { result: false, reason: "timeout" } };
    const client = fleetClientWithCommandBody(reject);
    for (const method of [
      () => client.stopCharging(),
      () => client.startCharging(),
      () => client.setChargeAmps(10),
    ] as const) {
      await assert.rejects(method, (err: unknown) => {
        assert.ok(err instanceof TeslaApiError);
        assert.equal(err.status, 200);
        assert.match(err.message, /timeout/);
        return true;
      });
    }
  });

  it("accepts idempotent charge_stop and charge_start responses", async () => {
    await fleetClientWithCommandBody({ response: { result: false, reason: "not_charging" } }).stopCharging();
    await fleetClientWithCommandBody({ response: { result: false, reason: "is_charging" } }).startCharging();
  });
});

describe("holdChargeOff stop retry", () => {
  function useTempSettings(): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evcharge-off-stop-"));
    process.env.TESLA_HOLDS_PATH = path.join(dir, "holds.json");
    process.env.CHARGE_FORCE_OFF_PATH = path.join(dir, "force.json");
    process.env.ACTIVE_VEHICLE_PATH = path.join(dir, "vehicle.json");
  }

  function pastStopBackoff(controller: InstanceType<typeof import("../src/controller/index.ts").ChargeController>): void {
    const internal = controller as unknown as { lastStopCommandAt: number };
    internal.lastStopCommandAt = 0;
  }

  function chargingAt(amps: number) {
    return {
      chargingState: "Charging",
      chargeAmps: amps,
      chargeLimitSoc: 80,
      batteryLevel: 40,
      chargerVoltage: 240,
      chargerActualCurrent: amps,
      pluggedIn: true,
      timestamp: new Date(),
    };
  }

  it("does not mark Charging stopped on rejected charge_stop and retries until success", async () => {
    useTempSettings();
    const { ChargeController } = await import("../src/controller/index.ts");
    let stops = 0;
    let reject = true;
    const goodwe = {
      async getSnapshot() {
        return {
          timestamp: new Date(),
          pvPowerW: 5000,
          loadPowerW: 400,
          gridPowerW: 4600,
          batteryPowerW: 0,
          batterySoc: null,
        };
      },
    };
    const tesla = {
      getVehicleTag: () => "5YJ3TESTVIN000001",
      setVehicleTag() {},
      async getChargeState() {
        return chargingAt(12);
      },
      async wakeUp() {},
      async startCharging() {
        throw new Error("should not start");
      },
      async stopCharging() {
        stops += 1;
        if (reject) throw new TeslaApiError("Tesla rejected charge_stop: timeout", 200);
      },
      async setChargeAmps() {},
    };
    const controller = new ChargeController(goodwe as never, tesla as never, null);
    const internal = controller as unknown as {
      tick(): Promise<void>;
      status: { vehicle: ReturnType<typeof chargingAt>; override: { enabled: boolean } };
      lastPolledVehicle: ReturnType<typeof chargingAt>;
    };
    const charging = chargingAt(12);
    internal.lastPolledVehicle = charging;
    internal.status.vehicle = charging;

    controller.setEnabled(false, "test");
    for (let i = 0; i < 50 && (controller as unknown as { tickInFlight: boolean }).tickInFlight; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(stops, 1);
    assert.equal(internal.status.vehicle.chargingState, "Charging");
    assert.notEqual(controller.getStatus().statusNote, "Charging stopped");
    assert.match(controller.getStatus().lastError ?? "", /timeout/);

    pastStopBackoff(controller);
    await internal.tick();
    assert.equal(stops, 2);
    assert.equal(internal.status.vehicle.chargingState, "Charging");

    reject = false;
    pastStopBackoff(controller);
    await internal.tick();
    assert.equal(stops, 3);
    assert.equal(internal.status.vehicle.chargingState, "Stopped");
    assert.equal(controller.getStatus().statusNote, "Charging stopped");
    assert.equal(controller.getStatus().lastError, null);
  });

  it("stops retrying charge_stop after the failure cap", async () => {
    useTempSettings();
    const { ChargeController } = await import("../src/controller/index.ts");
    let stops = 0;
    const goodwe = {
      async getSnapshot() {
        return {
          timestamp: new Date(),
          pvPowerW: 5000,
          loadPowerW: 400,
          gridPowerW: 4600,
          batteryPowerW: 0,
          batterySoc: null,
        };
      },
    };
    const tesla = {
      getVehicleTag: () => "5YJ3TESTVIN000001",
      setVehicleTag() {},
      async getChargeState() {
        return chargingAt(12);
      },
      async wakeUp() {},
      async startCharging() {
        throw new Error("should not start");
      },
      async stopCharging() {
        stops += 1;
        throw new TeslaApiError("Tesla rejected charge_stop: timeout", 200);
      },
      async setChargeAmps() {},
    };
    const controller = new ChargeController(goodwe as never, tesla as never, null);
    const internal = controller as unknown as {
      tick(): Promise<void>;
      status: { vehicle: ReturnType<typeof chargingAt> };
      lastPolledVehicle: ReturnType<typeof chargingAt>;
    };
    const charging = chargingAt(12);
    internal.lastPolledVehicle = charging;
    internal.status.vehicle = charging;
    internal.status.vehicle = charging;
    controller.setEnabled(false, "test");
    for (let i = 0; i < 50 && (controller as unknown as { tickInFlight: boolean }).tickInFlight; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    for (let i = 0; i < 5; i += 1) {
      pastStopBackoff(controller);
      await internal.tick();
    }
    assert.equal(stops, 3);
    assert.equal(internal.status.vehicle.chargingState, "Charging");
    assert.match(controller.getStatus().lastError ?? "", /timeout/);
  });
});