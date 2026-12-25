process.env.GOODWE_SEMS_ACCOUNT ??= "test-account";
process.env.GOODWE_SEMS_PASSWORD ??= "test-password";
process.env.GOODWE_STATION_ID ??= "test-station";
process.env.TESLA_CLIENT_ID ??= "test-client";
process.env.TESLA_CLIENT_SECRET ??= "test-secret";
process.env.TESLA_REFRESH_TOKEN ??= "test-refresh";
process.env.TESLA_VEHICLE_TAG ??= "5YJ3TESTVIN000001";
process.env.QUIET_HOURS_START ??= "";
process.env.QUIET_HOURS_END ??= "";
process.env.TESLA_WAKE_MAX_ATTEMPTS ??= "3";
process.env.TESLA_WAKE_RETRY_GAP_MS ??= "30000";
process.env.TESLA_WAKE_POLL_RETRY_MS ??= "15";
process.env.TESLA_WAKE_POLL_MAX_MS ??= "40";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldWakeAfterAsleepMiss, wakeFailedNotice, wakeRetryGapOpen } from "../src/controller/teslaRecovery.ts";

const { TeslaApiError, TeslaFleetClient, parseRetryAfterMs } = await import("../src/tesla/client.ts");

const VIN = "5YJ3TESTVIN000001";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evcharge-wake-"));
  process.env.TESLA_HOLDS_PATH = path.join(dir, "holds.json");
  process.env.CHARGE_FORCE_OFF_PATH = path.join(dir, "force.json");
  process.env.ACTIVE_VEHICLE_PATH = path.join(dir, "vehicle.json");
}

function solar(pvPowerW: number, loadPowerW: number) {
  return {
    timestamp: new Date(),
    pvPowerW,
    loadPowerW,
    gridPowerW: pvPowerW - loadPowerW,
    batteryPowerW: 0,
    batterySoc: 0,
  };
}

function stopped(pluggedIn = true): ChargeState {
  return {
    chargingState: "Stopped",
    chargeAmps: 5,
    chargeLimitSoc: 80,
    batteryLevel: 50,
    chargerVoltage: 0,
    chargerActualCurrent: 0,
    pluggedIn,
    timestamp: new Date(),
  };
}

async function settle(internal: { tickInFlight: boolean }): Promise<void> {
  for (let i = 0; i < 80 && internal.tickInFlight; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(internal.tickInFlight, false);
}

function asleepError(): InstanceType<typeof TeslaApiError> {
  return new TeslaApiError("HTTP 408 vehicle unavailable: vehicle is offline or asleep", 408);
}

function ageWakeGap(internal: { lastWakeAttemptAt: number }, gapMs: number): void {
  internal.lastWakeAttemptAt = Date.now() - gapMs - 1_000;
}

const WAKE_NOTICE =
  "Car didn't wake after 3 attempts — check car signal or Tesla app, then toggle Solar Off/On to retry.";

describe("TeslaFleetClient.wakeUp", () => {
  it("POSTs wake_up on the Fleet API host and reports online", async () => {
    const client = new TeslaFleetClient(
      "https://fleet-api.test",
      "client",
      "secret",
      "refresh",
      VIN,
      "https://localhost:4443"
    );
    const calls: { path: string; baseUrl?: string }[] = [];
    const internal = client as TeslaFleetClient & {
      accessToken: string;
      request: (method: string, path: string, body?: unknown, opts?: { baseUrl?: string }) => Promise<unknown>;
    };
    internal.accessToken = "token";
    internal.request = async (_method, path, _body, opts) => {
      calls.push({ path, baseUrl: opts?.baseUrl });
      return { response: { state: "online", vin: VIN } };
    };

    const result = await client.wakeUp(VIN);
    assert.equal(result.online, true);
    assert.equal(result.state, "online");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.path, `/api/1/vehicles/${VIN}/wake_up`);
    assert.equal(calls[0]?.baseUrl, undefined, "wake_up stays on the Fleet API host, not the command proxy");
  });

  it("returns online false when Tesla still reports asleep", async () => {
    const client = new TeslaFleetClient("https://fleet-api.test", "client", "secret", "refresh", VIN);
    const internal = client as TeslaFleetClient & {
      accessToken: string;
      request: () => Promise<unknown>;
    };
    internal.accessToken = "token";
    internal.request = async () => ({ response: { state: "asleep" } });
    const result = await client.wakeUp(VIN);
    assert.equal(result.online, false);
    assert.equal(result.state, "asleep");
  });

  it("parses Retry-After seconds", () => {
    assert.equal(parseRetryAfterMs("12"), 12_000);
    assert.equal(parseRetryAfterMs(null), undefined);
  });
});

describe("automatic wake_up while solar is on", () => {
  it("wakes once on Solar On while asleep, polls, and starts charging", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");

    const wakes: string[] = [];
    const polls: string[] = [];
    const starts: number[] = [];
    const amps: number[] = [];
    let online = false;
    let charging = false;

    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        polls.push(online ? "online" : "asleep");
        if (!online) throw asleepError();
        return {
          ...stopped(true),
          chargingState: charging ? "Charging" : "Stopped",
          chargerVoltage: charging ? 240 : 0,
          chargerActualCurrent: charging ? 8 : 0,
          timestamp: new Date(),
        };
      },
      async wakeUp(vin?: string) {
        wakes.push(vin ?? VIN);
        online = true;
        return { online: true, state: "online" };
      },
      async startCharging() {
        starts.push(Date.now());
        charging = true;
      },
      async stopCharging() {},
      async setChargeAmps(value: number) {
        amps.push(value);
      },
    };

    const controller = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const internal = controller as unknown as {
      tick(): Promise<void>;
      tickInFlight: boolean;
      vehicleDataPaused: boolean;
      status: { teslaWait: string };
    };

    controller.getStatus().teslaWait = "asleep";
    internal.vehicleDataPaused = true;
    controller.setEnabled(true, "dashboard");
    await settle(internal);

    assert.equal(wakes.length, 1, "Solar On sends a single wake_up");
    assert.equal(wakes[0], VIN);
    assert.ok(polls.length >= 1, "polls vehicle_data after wake");
    assert.equal(internal.vehicleDataPaused, false);
    assert.equal(starts.length, 1, "charge_start runs as soon as the car is online");
    assert.ok(amps.length >= 1, "set_charging_amps follows start");
    assert.equal(controller.getStatus().override.enabled, true);
  });

  it("wakes when the enable probe fails with offline/asleep", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");
    let online = false;
    const wakes: number[] = [];
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        if (!online) throw asleepError();
        return { ...stopped(true), timestamp: new Date() };
      },
      async wakeUp() {
        wakes.push(Date.now());
        online = true;
        return { online: true, state: "online" };
      },
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps() {},
    };
    const controller = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const internal = controller as unknown as { tickInFlight: boolean };
    controller.setEnabled(true, "dashboard");
    await settle(internal);
    assert.equal(wakes.length, 1);
    assert.ok(
      ["Stopped", "Starting", "Charging"].includes(controller.getStatus().vehicle?.chargingState ?? ""),
      "vehicle_data after wake is used for control"
    );
  });

  it("retries vehicle_data when wake_up still reports asleep", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");
    let polls = 0;
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        polls += 1;
        if (polls < 3) throw asleepError();
        return { ...stopped(true), timestamp: new Date() };
      },
      async wakeUp() {
        return { online: false, state: "asleep" };
      },
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps() {},
    };
    const controller = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const internal = controller as unknown as { tickInFlight: boolean; vehicleDataPaused: boolean };
    controller.setEnabled(true, "dashboard");
    await settle(internal);
    assert.ok(polls >= 3, "bounded retry polls until vehicle_data succeeds");
    assert.equal(internal.vehicleDataPaused, false);
  });

  it("retries wake_up 3 times with a 30s gap when the car stays asleep", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");
    const { config } = await import("../src/config.ts");
    const wakeAt: number[] = [];
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        throw asleepError();
      },
      async wakeUp() {
        wakeAt.push(Date.now());
        return { online: false, state: "asleep" };
      },
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps() {},
    };
    const controller = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const internal = controller as unknown as {
      tick(): Promise<void>;
      tickInFlight: boolean;
      lastWakeAttemptAt: number;
    };

    assert.equal(config.tesla.wakeMaxAttempts, 3);
    assert.equal(config.tesla.wakeRetryGapMs, 30_000);

    controller.setEnabled(true, "dashboard");
    await settle(internal);
    assert.equal(wakeAt.length, 1, "first wake_up on Solar On");

    await internal.tick();
    assert.equal(wakeAt.length, 1, "30s gap blocks a second wake_up on the next tick");

    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    assert.equal(wakeAt.length, 2, "second wake_up after the 30s gap");

    await internal.tick();
    assert.equal(wakeAt.length, 2, "gap still holds after the second attempt");

    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    assert.equal(wakeAt.length, 3, "third wake_up after another 30s gap");
    assert.ok(wakeAt[1]! - wakeAt[0]! >= 0);
  });

  it("stops after the 3rd failed wake and sets the dashboard notice", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");
    const { config } = await import("../src/config.ts");
    let wakes = 0;
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        throw asleepError();
      },
      async wakeUp() {
        wakes += 1;
        return { online: false, state: "asleep" };
      },
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps() {},
    };
    const controller = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const internal = controller as unknown as {
      tick(): Promise<void>;
      tickInFlight: boolean;
      lastWakeAttemptAt: number;
    };

    controller.setEnabled(true, "dashboard");
    await settle(internal);
    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    assert.equal(wakes, 3);
    assert.equal(controller.getStatus().wakeNotice, WAKE_NOTICE);
    assert.equal(controller.getStatus().statusNote, WAKE_NOTICE);

    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    await internal.tick();
    assert.equal(wakes, 3, "no further wake_up after the 3rd failed attempt");
    assert.equal(controller.getStatus().wakeNotice, WAKE_NOTICE);
  });

  it("succeeds on attempt 1, 2, or 3, resets the counter, and starts charging", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");
    const { config } = await import("../src/config.ts");

    for (const succeedOn of [1, 2, 3]) {
      useFreshHoldsFile();
      let wakes = 0;
      let online = false;
      let charging = false;
      const starts: number[] = [];
      const tesla = {
        getVehicleTag: () => VIN,
        setVehicleTag() {},
        async getChargeState() {
          if (!online) throw asleepError();
          return {
            ...stopped(true),
            chargingState: charging ? "Charging" : "Stopped",
            chargerVoltage: charging ? 240 : 0,
            chargerActualCurrent: charging ? 8 : 0,
            timestamp: new Date(),
          };
        },
        async wakeUp() {
          wakes += 1;
          if (wakes >= succeedOn) {
            online = true;
            return { online: true, state: "online" };
          }
          return { online: false, state: "asleep" };
        },
        async startCharging() {
          starts.push(Date.now());
          charging = true;
        },
        async stopCharging() {},
        async setChargeAmps() {},
      };
      const controller = new ChargeController(
        { getSnapshot: async () => solar(4500, 400) } as never,
        tesla as never,
        null
      );
      const internal = controller as unknown as {
        tick(): Promise<void>;
        tickInFlight: boolean;
        lastWakeAttemptAt: number;
        wakeFailedAttempts: number;
      };

      controller.setEnabled(true, "dashboard");
      await settle(internal);
      while (wakes < succeedOn) {
        ageWakeGap(internal, config.tesla.wakeRetryGapMs);
        await internal.tick();
      }
      assert.equal(wakes, succeedOn, `wake succeeds on attempt ${succeedOn}`);
      assert.equal(internal.wakeFailedAttempts, 0, "success resets the failed-attempt counter");
      assert.equal(controller.getStatus().wakeNotice, null, "success clears the wake notice");
      assert.ok(starts.length >= 1, `charging starts after wake attempt ${succeedOn}`);
    }
  });

  it("resets the 3-attempt counter when Solar is toggled Off then On, or the vehicle changes", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");
    const { config } = await import("../src/config.ts");
    const { saveActiveVehicleTag } = await import("../src/controller/chargeSettings.ts");
    saveActiveVehicleTag(VIN);
    let wakes = 0;
    let tag = VIN;
    const tesla = {
      getVehicleTag: () => tag,
      setVehicleTag(next: string) {
        tag = next;
      },
      async getChargeState() {
        throw asleepError();
      },
      async wakeUp() {
        wakes += 1;
        return { online: false, state: "asleep" };
      },
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps() {},
    };
    const controller = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const internal = controller as unknown as {
      tick(): Promise<void>;
      tickInFlight: boolean;
      lastWakeAttemptAt: number;
      wakeFailedAttempts: number;
    };

    controller.setEnabled(true, "dashboard");
    await settle(internal);
    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    assert.equal(wakes, 3);
    assert.equal(controller.getStatus().wakeNotice, WAKE_NOTICE);

    controller.setEnabled(false, "dashboard");
    await settle(internal);
    controller.setEnabled(true, "dashboard");
    await settle(internal);
    assert.equal(wakes, 4, "Solar Off/On grants a fresh wake attempt");
    assert.equal(controller.getStatus().wakeNotice, null);
    assert.equal(internal.wakeFailedAttempts, 1);

    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    ageWakeGap(internal, config.tesla.wakeRetryGapMs);
    await internal.tick();
    assert.equal(wakes, 6);
    assert.equal(controller.getStatus().wakeNotice, WAKE_NOTICE);

    controller.setVehicleTag("5YJ3TESTVIN000002", "dashboard");
    await settle(internal);
    assert.equal(wakes, 7, "switching vehicle grants a fresh wake attempt");
    assert.equal(controller.getStatus().wakeNotice, null);
    assert.equal(internal.wakeFailedAttempts, 1);
  });

  it("wakes on a later tick while solar is already on and the car is asleep", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");
    let online = false;
    let wakes = 0;
    const starts: number[] = [];
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        if (!online) throw asleepError();
        return { ...stopped(true), timestamp: new Date() };
      },
      async wakeUp() {
        wakes += 1;
        online = true;
        return { online: true, state: "online" };
      },
      async startCharging() {
        starts.push(Date.now());
      },
      async stopCharging() {},
      async setChargeAmps() {},
    };
    const controller = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const internal = controller as unknown as {
      tick(): Promise<void>;
      tickInFlight: boolean;
      vehicleDataPaused: boolean;
      lastWakeAttemptAt: number;
      status: { override: { enabled: boolean }; teslaWait: string; vehicle: ChargeState | null };
      lastPolledVehicle: ChargeState | null;
    };

    internal.status.override.enabled = true;
    internal.vehicleDataPaused = true;
    internal.status.teslaWait = "asleep";
    internal.status.vehicle = stopped(true);
    internal.lastPolledVehicle = stopped(true);
    internal.lastWakeAttemptAt = 0;
    await internal.tick();
    assert.equal(wakes, 1, "a normal tick wakes the car while solar stays on");
    assert.equal(internal.vehicleDataPaused, false);
    assert.ok(starts.length >= 1, "charging starts after the automatic wake");
  });

  it("does not wake when unplugged, Off, quiet hours, low solar, or rate-limited", async () => {
    useFreshHoldsFile();
    const { ChargeController } = await import("../src/controller/index.ts");

    const guardBase = {
      now: Date.now(),
      solarEnabled: true,
      quietHours: false,
      surplusPollReady: true,
      budgetBlocked: false,
      rateLimitedUntil: 0,
      surplusStartReady: true,
      lastWakeAttemptAt: 0,
      wakeRetryGapMs: 30_000,
      wakeFailedAttempts: 0,
      wakeMaxAttempts: 3,
      vehicleDataPaused: true,
    };

    assert.equal(shouldWakeAfterAsleepMiss({ ...guardBase, knownUnplugged: true }), false);
    assert.equal(shouldWakeAfterAsleepMiss({ ...guardBase, solarEnabled: false }), false);
    assert.equal(shouldWakeAfterAsleepMiss({ ...guardBase, quietHours: true }), false);
    assert.equal(shouldWakeAfterAsleepMiss({ ...guardBase, surplusPollReady: false }), false);
    assert.equal(shouldWakeAfterAsleepMiss({ ...guardBase, rateLimitedUntil: Date.now() + 60_000 }), false);
    assert.equal(shouldWakeAfterAsleepMiss({ ...guardBase, wakeFailedAttempts: 3 }), false);
    assert.equal(wakeRetryGapOpen(100_000, 90_000, 30_000), false);
    assert.equal(wakeRetryGapOpen(100_000 + 30_000, 90_000, 30_000), true);
    assert.equal(wakeFailedNotice(3), WAKE_NOTICE);

    let wakes = 0;
    const tesla = {
      getVehicleTag: () => VIN,
      setVehicleTag() {},
      async getChargeState() {
        throw asleepError();
      },
      async wakeUp() {
        wakes += 1;
        return { online: true, state: "online" };
      },
      async startCharging() {},
      async stopCharging() {},
      async setChargeAmps() {},
    };

    const offController = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const offInternal = offController as unknown as { tick(): Promise<void>; tickInFlight: boolean };
    offController.setEnabled(false, "dashboard");
    await settle(offInternal);
    await offInternal.tick();
    assert.equal(wakes, 0, "Solar Off never wakes");

    const low = new ChargeController(
      { getSnapshot: async () => solar(800, 400) } as never,
      tesla as never,
      null
    );
    const lowInternal = low as unknown as {
      tickInFlight: boolean;
      status: { vehicle: ChargeState | null };
      lastPolledVehicle: ChargeState | null;
    };
    lowInternal.status.vehicle = stopped(true);
    lowInternal.lastPolledVehicle = stopped(true);
    low.setEnabled(true, "dashboard");
    await settle(lowInternal);
    assert.equal(wakes, 0, "surplus below the 5 A minimum does not wake on On");

    const unplugged = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const unpluggedInternal = unplugged as unknown as {
      tickInFlight: boolean;
      status: { vehicle: ChargeState | null; teslaWait: string };
      lastPolledVehicle: ChargeState | null;
      vehicleDataPaused: boolean;
    };
    const snap = stopped(false);
    unpluggedInternal.status.vehicle = snap;
    unpluggedInternal.lastPolledVehicle = snap;
    unpluggedInternal.status.teslaWait = "asleep";
    unpluggedInternal.vehicleDataPaused = true;
    unplugged.setEnabled(true, "dashboard");
    await settle(unpluggedInternal);
    assert.equal(wakes, 0, "known unplugged does not wake on On");

    const limited = new ChargeController(
      { getSnapshot: async () => solar(4500, 400) } as never,
      tesla as never,
      null
    );
    const limitedInternal = limited as unknown as {
      tick(): Promise<void>;
      tickInFlight: boolean;
      status: { vehicle: ChargeState | null; teslaWait: string };
      lastPolledVehicle: ChargeState | null;
      vehicleDataPaused: boolean;
    };
    limitedInternal.status.vehicle = stopped(true);
    limitedInternal.lastPolledVehicle = stopped(true);
    limitedInternal.status.teslaWait = "asleep";
    limitedInternal.vehicleDataPaused = true;
    limited.noteRateLimit("test");
    limited.setEnabled(true, "dashboard");
    await settle(limitedInternal);
    await limitedInternal.tick();
    assert.equal(wakes, 0, "rate-limited Tesla never wakes");
  });
});
