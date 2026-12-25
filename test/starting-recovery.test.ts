process.env.GOODWE_SEMS_ACCOUNT ??= "test-account";
process.env.GOODWE_SEMS_PASSWORD ??= "test-password";
process.env.GOODWE_STATION_ID ??= "test-station";
process.env.TESLA_CLIENT_ID ??= "test-client";
process.env.TESLA_CLIENT_SECRET ??= "test-secret";
process.env.TESLA_REFRESH_TOKEN ??= "test-refresh";
process.env.TESLA_VEHICLE_TAG ??= "5YJ3TESTVIN000001";
process.env.QUIET_HOURS_START ??= "";
process.env.QUIET_HOURS_END ??= "";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_PLUG_IN_BURST_MAX_MS } from "../src/controller/teslaRecovery.ts";
import { chargeAmpsAvailable } from "../src/controller/chargeRamp.ts";

const VIN = "5YJXDCE25JF080915";

type ChargeState = {
  chargingState: string;
  chargeAmps: number;
  chargeLimitSoc: number;
  batteryLevel: number;
  chargerVoltage: number;
  chargerActualCurrent: number;
  pluggedIn: boolean;
  timestamp: Date;
};

function useFreshHoldsFile(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evcharge-starting-"));
  process.env.TESLA_HOLDS_PATH = path.join(dir, "holds.json");
  process.env.CHARGE_FORCE_OFF_PATH = path.join(dir, "force.json");
  process.env.ACTIVE_VEHICLE_PATH = path.join(dir, "vehicle.json");
}

function solar(pvPowerW: number, loadPowerW: number, timestamp = new Date()) {
  return {
    timestamp,
    pvPowerW,
    loadPowerW,
    gridPowerW: pvPowerW - loadPowerW,
    batteryPowerW: 0,
    batterySoc: 0,
  };
}

function startingSnapshot(timestamp: Date, chargeAmps = 8): ChargeState {
  return {
    chargingState: "Starting",
    chargeAmps,
    chargeLimitSoc: 90,
    batteryLevel: 64,
    chargerVoltage: 0,
    chargerActualCurrent: 0,
    pluggedIn: true,
    timestamp,
  };
}

function chargingSnapshot(chargeAmps: number): ChargeState {
  return {
    chargingState: "Charging",
    chargeAmps,
    chargeLimitSoc: 90,
    batteryLevel: 64,
    chargerVoltage: 240,
    chargerActualCurrent: chargeAmps,
    pluggedIn: true,
    timestamp: new Date(),
  };
}

function stoppedSnapshot(): ChargeState {
  return {
    chargingState: "Stopped",
    chargeAmps: 5,
    chargeLimitSoc: 90,
    batteryLevel: 64,
    chargerVoltage: 0,
    chargerActualCurrent: 0,
    pluggedIn: true,
    timestamp: new Date(),
  };
}

describe("stuck Starting recovery", () => {
  it("clears teslaWait asleep after a successful amp command and polls vehicle_data while Starting", async () => {
    useFreshHoldsFile();
    const { saveActiveVehicleTag } = await import("../src/controller/chargeSettings.ts");
    saveActiveVehicleTag(VIN);
    const { ChargeController } = await import("../src/controller/index.ts");
    const { config } = await import("../src/config.ts");

    let polls = 0;
    let phase: "starting" | "charging" = "starting";
    const staleAt = new Date(Date.now() - 14 * 60 * 1000);
    const goodwe = {
      async getSnapshot() {
        return solar(2640, 666);
      },
    };
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        polls += 1;
        if (phase === "charging") return chargingSnapshot(8);
        return { ...startingSnapshot(new Date()), timestamp: new Date() };
      },
      async wakeUp() {
        throw new Error("must not wake_up");
      },
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps() {},
    };

    const controller = new ChargeController(goodwe as never, tesla as never, null);
    const internal = controller as unknown as {
      tick(): Promise<void>;
      sendAmps(target: number, reported: number): Promise<string>;
      vehicleDataPaused: boolean;
      plugInBurstActive: boolean;
      lastPolledVehicle: ChargeState | null;
      lastFallbackAttemptAt: number;
      haveFreshControlState: boolean;
      status: { override: { enabled: boolean }; vehicle: ChargeState | null; teslaWait: string; decision: string };
    };

    const stale = startingSnapshot(staleAt);
    internal.status.override.enabled = true;
    internal.status.vehicle = stale;
    internal.status.surplusW = 1974;
    internal.status.solar = solar(2640, 666);
    internal.lastPolledVehicle = stale;
    internal.vehicleDataPaused = true;
    internal.status.teslaWait = "asleep";
    internal.plugInBurstActive = true;
    internal.haveFreshControlState = true;
    controller.getStatus().teslaWait = "asleep";

    const pollsBefore = polls;
    assert.equal(await internal.sendAmps(8, 5), "sent");
    assert.equal(internal.vehicleDataPaused, false, "successful command clears the asleep pause");
    assert.notEqual(controller.getStatus().teslaWait, "asleep");
    assert.ok(polls > pollsBefore, "vehicle_data is unblocked after the car answers a command");

    phase = "charging";
    internal.plugInBurstActive = true;
    internal.lastFallbackAttemptAt = Date.now() - config.pollIntervalMs - 1_000;
    await internal.tick();
    assert.equal(controller.getStatus().vehicle?.chargingState, "Charging");
    assert.notEqual(controller.getStatus().teslaWait, "asleep");
    assert.equal(controller.getStatus().decision, "charging");
  });

  it("retries charge_start when a reachable poll still shows Stopped", async () => {
    useFreshHoldsFile();
    const { saveActiveVehicleTag } = await import("../src/controller/chargeSettings.ts");
    saveActiveVehicleTag(VIN);
    const { ChargeController } = await import("../src/controller/index.ts");

    let starts = 0;
    let polls = 0;
    const staleAt = new Date(Date.now() - 10 * 60 * 1000);
    const goodwe = {
      async getSnapshot() {
        return solar(2640, 666);
      },
    };
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        polls += 1;
        return stoppedSnapshot();
      },
      async wakeUp() {
        throw new Error("must not wake_up");
      },
      async startCharging() {
        starts += 1;
      },
      async stopCharging() {},
      async setChargeAmps() {},
    };

    const controller = new ChargeController(goodwe as never, tesla as never, null);
    const internal = controller as unknown as {
      sendAmps(target: number, reported: number): Promise<string>;
      vehicleDataPaused: boolean;
      lastPolledVehicle: ChargeState | null;
      lastStartCommandAt: number;
      status: {
        override: { enabled: boolean };
        vehicle: ChargeState | null;
        teslaWait: string;
        decision: string;
        surplusW: number | null;
      };
    };

    const stale = startingSnapshot(staleAt);
    internal.status.override.enabled = true;
    internal.status.vehicle = stale;
    internal.status.decision = "charging";
    internal.status.surplusW = 1974;
    internal.status.solar = solar(2640, 666);
    internal.lastPolledVehicle = stale;
    internal.vehicleDataPaused = true;
    internal.status.teslaWait = "asleep";
    internal.lastStartCommandAt = Date.now() - 10 * 60 * 1000;
    controller.getStatus().decision = "charging";
    controller.getStatus().surplusW = 1974;

    assert.equal(await internal.sendAmps(8, 5), "sent");
    assert.ok(polls >= 1, "confirm poll runs once the command proves the car is reachable");
    assert.equal(starts, 1, "charge_start is retried when vehicle_data still shows Stopped");
    assert.equal(internal.vehicleDataPaused, false);
  });

  it("does not immediately restart a starting burst after timeout", async () => {
    useFreshHoldsFile();
    const { saveActiveVehicleTag } = await import("../src/controller/chargeSettings.ts");
    saveActiveVehicleTag(VIN);
    const { ChargeController } = await import("../src/controller/index.ts");

    const staleAt = new Date(Date.now() - 14 * 60 * 1000);
    const goodwe = {
      async getSnapshot() {
        return solar(2640, 666);
      },
    };
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        return startingSnapshot(new Date());
      },
      async wakeUp() {
        throw new Error("must not wake_up");
      },
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps() {},
    };

    const controller = new ChargeController(goodwe as never, tesla as never, null);
    const internal = controller as unknown as {
      tick(): Promise<void>;
      plugInBurstActive: boolean;
      plugInBurstStartedAt: number;
      plugInBurstCooldownUntil: number;
      lastPolledVehicle: ChargeState | null;
      lastObservedPluggedIn: boolean | null;
      haveFreshControlState: boolean;
      status: { override: { enabled: boolean }; vehicle: ChargeState | null };
    };

    const stale = startingSnapshot(staleAt);
    internal.status.override.enabled = true;
    internal.status.vehicle = stale;
    internal.lastPolledVehicle = stale;
    internal.lastObservedPluggedIn = true;
    internal.haveFreshControlState = true;
    internal.plugInBurstActive = true;
    internal.plugInBurstStartedAt = Date.now() - DEFAULT_PLUG_IN_BURST_MAX_MS - 1_000;

    await internal.tick();
    assert.equal(internal.plugInBurstActive, false, "timeout ends the burst");
    assert.ok(internal.plugInBurstCooldownUntil > Date.now());

    await internal.tick();
    await internal.tick();
    assert.equal(
      internal.plugInBurstActive,
      false,
      "stale Starting must not immediately re-enter a starting burst"
    );
  });
});

describe("charge-rate responsiveness", () => {
  it("lowers amps on the next send without waiting out the raise gap", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");

    const amps: number[] = [];
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        return chargingSnapshot(12);
      },
      async wakeUp() {},
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps(value: number) {
        amps.push(value);
      },
    };

    const controller = new ChargeController({} as never, tesla as never, null);
    const internal = controller as unknown as {
      sendAmps(target: number, reported: number): Promise<string>;
      lastAmpAcceptedAt: number;
      plugInBurstActive: boolean;
    };

    internal.plugInBurstActive = false;
    assert.equal(await internal.sendAmps(12, 5), "sent");
    assert.equal(await internal.sendAmps(8, 12), "sent", "lowering is not blocked by the raise gap");
    assert.equal(await internal.sendAmps(10, 8), "held", "raising still waits for the amp-change gap");
    assert.deepEqual(amps, [12, 8]);
  });

  it("defaults the raise gap to 30s and keeps the min(evDraw, load) overshoot cap", async () => {
    const { config } = await import("../src/config.ts");
    assert.equal(config.tesla.ampChangeMinIntervalMs, 30_000);

    const vehicle = { chargerVoltage: 233, chargerActualCurrent: 25 };
    const surplusW = 4320 - 439;
    const amps = chargeAmpsAvailable(surplusW, 439, vehicle, 240, 1);
    assert.equal(amps, Math.floor(4320 / 240), "stale load still caps add-back at min(evDraw, load)");
  });

  it("raises amps after a 30s gap once a ~29s GoodWe sample arrives", async () => {
    useFreshHoldsFile();
    const { saveActiveVehicleTag } = await import("../src/controller/chargeSettings.ts");
    saveActiveVehicleTag(VIN);
    const { ChargeController } = await import("../src/controller/index.ts");

    const amps: number[] = [];
    let solarTs = Date.now();
    let pvPowerW = 3600;
    const goodwe = {
      async getSnapshot() {
        return solar(pvPowerW, 400, new Date(solarTs));
      },
    };
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        return chargingSnapshot(amps.at(-1) ?? 8);
      },
      async wakeUp() {},
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps(value: number) {
        amps.push(value);
      },
    };

    const controller = new ChargeController(goodwe as never, tesla as never, null);
    const internal = controller as unknown as {
      tick(): Promise<void>;
      lastPolledVehicle: ChargeState | null;
      lastAmpAcceptedAt: number;
      lastAmpCommandAt: number;
      ampRaiseBlockedUntilSolarMs: number;
      plugInBurstActive: boolean;
      haveFreshControlState: boolean;
      lastFallbackAttemptAt: number;
      status: { override: { enabled: boolean }; vehicle: ChargeState | null };
    };

    const charging = chargingSnapshot(8);
    internal.status.override.enabled = true;
    internal.status.vehicle = charging;
    internal.lastPolledVehicle = charging;
    internal.haveFreshControlState = true;
    internal.plugInBurstActive = false;
    internal.lastFallbackAttemptAt = Date.now() - 300_000 - 1_000;

    await internal.tick();
    const firstTarget = amps.at(-1);
    assert.ok(firstTarget !== undefined && firstTarget > 8);

    pvPowerW = 5200;
    solarTs += 29_200;
    internal.lastAmpAcceptedAt = Date.now() - 30_000 - 500;
    internal.lastAmpCommandAt = internal.lastAmpAcceptedAt;
    internal.lastPolledVehicle = chargingSnapshot(firstTarget);
    internal.status.vehicle = internal.lastPolledVehicle;
    internal.lastFallbackAttemptAt = Date.now() - 300_000 - 1_000;
    await internal.tick();
    const raised = amps.at(-1);
    assert.ok(raised !== undefined && raised > firstTarget, "29.x s sample must not skip the raise tick");
  });
});
