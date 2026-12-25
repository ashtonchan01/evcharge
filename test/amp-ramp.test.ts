import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AMP_RAISE_SOLAR_GATE_JITTER_MS,
  AMP_RAISE_SOLAR_GATE_MS,
  ampRaiseBlockedUntilSolarMs,
  carAvailableWatts,
  chargeAmpsAvailable,
  clampEvDrawInLoad,
  solarSampleAllowsAmpRaise,
} from "../src/controller/chargeRamp.ts";

describe("chargeRamp amps from solar surplus", () => {
  const line = { chargerVoltage: 240, chargerPhases: 1 };

  it("stale load (car draw not in GoodWe load yet) uses only load-capped add-back", () => {
    // House load ~439 W in SEMS; car already drawing 25 A but not reflected in load.
    const vehicle = { chargerVoltage: 233, chargerActualCurrent: 25 };
    const surplusW = 4320 - 439;
    const amps = chargeAmpsAvailable(surplusW, 439, vehicle, line.chargerVoltage, line.chargerPhases);
    assert.equal(clampEvDrawInLoad(233 * 25, 439), 439);
    assert.equal(chargeAmpsAvailable(surplusW, 439, vehicle, 240, 1), Math.floor((4320 - 439 + 439) / 240));
    assert.equal(amps, Math.floor(4320 / 240));
  });

  it("load includes car draw — home-only surplus matches pv minus house load", () => {
    // pv 4320 W, load 6174 W (349 W house + ~5825 W car), grid importing.
    const pv = 4320;
    const load = 6174;
    const surplusW = pv - load;
    const vehicle = { chargerVoltage: 233, chargerActualCurrent: 25 };
    const evDrawW = 233 * 25;
    assert.equal(evDrawW, 5825);
    const available = carAvailableWatts(surplusW, load, vehicle);
    assert.equal(available, pv - 349);
    const amps = chargeAmpsAvailable(surplusW, load, vehicle, 240, 1);
    assert.equal(amps, 16);
  });

  it("does not allow amp raise before a newer GoodWe sample (timestamp + gate)", () => {
    const commandSolarMs = 1_000_000;
    const blockedUntil = ampRaiseBlockedUntilSolarMs(commandSolarMs, AMP_RAISE_SOLAR_GATE_MS);
    assert.equal(blockedUntil, commandSolarMs + AMP_RAISE_SOLAR_GATE_MS);
    assert.equal(
      solarSampleAllowsAmpRaise(commandSolarMs + AMP_RAISE_SOLAR_GATE_MS - AMP_RAISE_SOLAR_GATE_JITTER_MS - 1, blockedUntil),
      false
    );
    assert.equal(
      solarSampleAllowsAmpRaise(commandSolarMs + AMP_RAISE_SOLAR_GATE_MS - AMP_RAISE_SOLAR_GATE_JITTER_MS, blockedUntil),
      true
    );
    assert.equal(solarSampleAllowsAmpRaise(commandSolarMs + AMP_RAISE_SOLAR_GATE_MS, blockedUntil), true);
    assert.equal(solarSampleAllowsAmpRaise(0, 0), true);
  });

  it("allows a 29.x s GoodWe sample so a 30 s poll loop does not skip a raise tick", () => {
    const commandSolarMs = 2_000_000;
    const blockedUntil = ampRaiseBlockedUntilSolarMs(commandSolarMs);
    assert.equal(solarSampleAllowsAmpRaise(commandSolarMs + 29_200, blockedUntil), true);
    assert.equal(solarSampleAllowsAmpRaise(commandSolarMs + 24_000, blockedUntil), false);
  });

  it("allows immediate decrease when import shrinks available amps", () => {
    const reportedAmps = 25;
    const commandSolarMs = 2_000_000;
    const blockedUntil = ampRaiseBlockedUntilSolarMs(commandSolarMs);
    const solarTimestampMs = commandSolarMs + 5_000;
    assert.equal(solarSampleAllowsAmpRaise(solarTimestampMs, blockedUntil), false);

    const surplusW = -500;
    const load = 7000;
    const vehicle = { chargerVoltage: 233, chargerActualCurrent: 25 };
    const target = chargeAmpsAvailable(surplusW, load, vehicle, 240, 1);
    assert.ok(target < reportedAmps);
    let amps = Math.max(5, Math.min(32, target));
    if (
      amps > reportedAmps &&
      !solarSampleAllowsAmpRaise(solarTimestampMs, blockedUntil)
    ) {
      amps = Math.min(amps, reportedAmps);
    }
    assert.ok(amps < reportedAmps);
    assert.equal(amps, target);
  });
});