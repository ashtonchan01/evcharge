/** Wait for a fresher GoodWe sample before raising amps after charge_start / set_charging_amps. */
export const AMP_RAISE_SOLAR_GATE_MS = 30_000;
/**
 * A 30 s POLL_INTERVAL_MS loop plus a slower GoodWe fetch can land the next
 * sample at 29.x s. Allow that tick instead of skipping a whole extra cycle.
 */
export const AMP_RAISE_SOLAR_GATE_JITTER_MS = 5_000;

/** Car draw that is already included in the GoodWe house-load reading. */
export function clampEvDrawInLoad(evDrawW: number, loadPowerW: number): number {
  if (!Number.isFinite(evDrawW) || evDrawW <= 0) return 0;
  const load = Math.max(0, loadPowerW);
  return Math.min(evDrawW, load);
}

/**
 * Watts the car can draw without increasing net house load beyond solar PV.
 * GoodWe load may lag the car ramp; only add back draw that load already contains.
 */
export function carAvailableWatts(
  surplusW: number,
  loadPowerW: number,
  vehicle: { chargerVoltage: number; chargerActualCurrent: number }
): number {
  const evDrawW = Number(vehicle.chargerVoltage) * Number(vehicle.chargerActualCurrent);
  const evDrawInLoad = clampEvDrawInLoad(Number.isFinite(evDrawW) ? evDrawW : 0, loadPowerW);
  return surplusW + evDrawInLoad;
}

export function wattsToChargeAmps(watts: number, chargerVoltage: number, chargerPhases: number): number {
  if (!Number.isFinite(watts) || watts <= 0) return 0;
  const denom = chargerVoltage * chargerPhases;
  if (!Number.isFinite(denom) || denom <= 0) return 0;
  return Math.floor(watts / denom);
}

export function chargeAmpsAvailable(
  surplusW: number,
  loadPowerW: number,
  vehicle: { chargerVoltage: number; chargerActualCurrent: number },
  chargerVoltage: number,
  chargerPhases: number
): number {
  return wattsToChargeAmps(carAvailableWatts(surplusW, loadPowerW, vehicle), chargerVoltage, chargerPhases);
}

export function ampRaiseBlockedUntilSolarMs(solarTimestampMsAtCommand: number, gateMs = AMP_RAISE_SOLAR_GATE_MS): number {
  if (!Number.isFinite(solarTimestampMsAtCommand) || solarTimestampMsAtCommand <= 0) return 0;
  return solarTimestampMsAtCommand + gateMs;
}

/** True when this GoodWe sample is fresh enough to raise charge amps again. */
export function solarSampleAllowsAmpRaise(
  solarTimestampMs: number,
  blockedUntilSolarMs: number,
  jitterMs = AMP_RAISE_SOLAR_GATE_JITTER_MS
): boolean {
  if (blockedUntilSolarMs <= 0) return true;
  if (!Number.isFinite(solarTimestampMs)) return false;
  const jitter = Number.isFinite(jitterMs) && jitterMs > 0 ? jitterMs : 0;
  return solarTimestampMs >= blockedUntilSolarMs - jitter;
}