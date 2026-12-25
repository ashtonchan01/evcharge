/**
 * Cost gates for Tesla Fleet API calls.
 *
 * Oct 2026 billing (Ashton): the $16 monthly discount was used up, mostly by
 * Commands (6,383 / $9.96), then Data (1,220 / $3.81) and Wakes (52 / $1.62).
 * Streaming telemetry was the cheap path. Nothing in here may poll, wake, or
 * command faster than the configured recovery / command gaps, except one
 * explicit session: the user turned solar charging on (or picked a vehicle).
 * That session polls vehicle_data immediately. While solar charging is On,
 * an asleep car may be woken up to TESLA_WAKE_MAX_ATTEMPTS times, with
 * TESLA_WAKE_RETRY_GAP_MS between tries, so charging can start without
 * another tap. After the last failed attempt, automatic wakes stop until
 * the owner toggles Solar Off/On, switches vehicle, or the car comes online.
 * A non-billing 403 still uses the full cooldown. Billing EXCEEDED_LIMIT /
 * 402 does not.
 */

import { carAvailableWatts } from "./chargeRamp.js";

export type TeslaWait =
  | "none"
  | "waking"
  | "asleep"
  | "rate_limited"
  | "budget"
  | "auth"
  | "quiet_hours"
  | "low_solar";

/** Watts at the minimum charge rate (same formula as wattsToAmps inverse). */
export function minChargePowerW(minChargeAmps: number, chargerVoltage: number, chargerPhases: number): number {
  return minChargeAmps * chargerVoltage * chargerPhases;
}

/** Watts available to offer the car — same surplus + EV draw as ampsAvailable. */
export function carAvailableSurplusW(
  surplusW: number | null | undefined,
  vehicle?: { chargerVoltage: number; chargerActualCurrent: number } | null,
  loadPowerW?: number | null
): number | null {
  if (surplusW === null || surplusW === undefined || !Number.isFinite(surplusW)) return null;
  if (vehicle && loadPowerW !== null && loadPowerW !== undefined && Number.isFinite(loadPowerW)) {
    return carAvailableWatts(surplusW, loadPowerW, vehicle);
  }
  const evDrawW = vehicle ? Number(vehicle.chargerVoltage) * Number(vehicle.chargerActualCurrent) : 0;
  if (!Number.isFinite(evDrawW)) return surplusW;
  return surplusW + evDrawW;
}

/** True when car-available surplus meets the minimum-charge power bar. */
export function surplusAllowsVehicleDataPoll(
  surplusW: number | null | undefined,
  minPollSurplusW: number,
  vehicle?: { chargerVoltage: number; chargerActualCurrent: number } | null,
  loadPowerW?: number | null
): boolean {
  const available = carAvailableSurplusW(surplusW, vehicle, loadPowerW);
  if (available === null) return false;
  return available >= minPollSurplusW;
}

export type TeslaBlock = "billing" | "rate_limit" | "auth";

/**
 * EXCEEDED_LIMIT and HTTP 402 are the Fleet billing cap.
 * HTML "Access Denied" is the auth edge (auth.tesla.com WAF), not a vehicle rate limit.
 * A plain 429 is a transient rate limit. Other 403s keep the long cooldown.
 */
export function classifyTeslaBlock(status: number, message: string): TeslaBlock | null {
  const text = message.toLowerCase();
  if (
    status === 402 ||
    /exceeded_limit|billing|payment required|quota exceeded|spending limit|monthly limit|developer billing|insufficient fund/.test(
      text
    )
  ) {
    return "billing";
  }
  if (status === 403 && (/access denied/.test(text) || /<html/.test(text) || /edgesuite/.test(text))) {
    return "auth";
  }
  if (status === 403 || status === 429) return "rate_limit";
  return null;
}

/** True when a set_charging_amps call would change something Tesla doesn't already have. */
export function ampCommandNeeded(
  targetAmps: number,
  reportedAmps: number,
  _lastCommandedAmps: number | null
): boolean {
  if (!Number.isFinite(targetAmps)) return false;
  const target = Math.round(targetAmps);
  if (Number.isFinite(reportedAmps) && target === Math.round(reportedAmps)) return false;
  return true;
}

/** Same integer target as the last amps Tesla accepted — throttle at commandMinIntervalMs. */
export function ampCommandIsIdenticalRepeat(targetAmps: number, lastCommandedAmps: number | null): boolean {
  if (lastCommandedAmps === null || !Number.isFinite(lastCommandedAmps)) return false;
  return Math.round(targetAmps) === Math.round(lastCommandedAmps);
}

/**
 * True when the new target is below the car's current rate. Lowering is the
 * safe direction (clouds / extra house load) and must not wait out the raise gap.
 */
export function ampCommandIsLowering(
  targetAmps: number,
  reportedAmps: number,
  lastCommandedAmps: number | null
): boolean {
  if (!Number.isFinite(targetAmps)) return false;
  const target = Math.round(targetAmps);
  if (Number.isFinite(reportedAmps)) return target < Math.round(reportedAmps);
  if (lastCommandedAmps === null || !Number.isFinite(lastCommandedAmps)) return false;
  return target < Math.round(lastCommandedAmps);
}

export function commandGapElapsed(now: number, lastAt: number, minIntervalMs: number): boolean {
  if (lastAt <= 0) return true;
  return now - lastAt >= minIntervalMs;
}

export const DEFAULT_PLUG_IN_BURST_MAX_MS = 180_000;

export function chargingSessionActive(state: string): boolean {
  return state === "Charging" || state === "Starting";
}

export interface PlugInBurstPollInput {
  now: number;
  active: boolean;
  startedAt: number;
  lastFallbackAttemptAt: number;
  pollIntervalMs: number;
  maxDurationMs: number;
}

/** Burst window expired — stop paying for vehicle_data every solar cycle. */
export function plugInBurstCapReached(input: PlugInBurstPollInput): boolean {
  if (!input.active || input.startedAt <= 0) return false;
  return input.now - input.startedAt > input.maxDurationMs;
}

/** Poll cadence during plug-in burst (solar cycle), not the recovery gap. */
export function plugInBurstShouldPoll(input: PlugInBurstPollInput): boolean {
  if (!input.active || plugInBurstCapReached(input)) return false;
  const gap = Math.max(input.pollIntervalMs, 1);
  const since =
    input.lastFallbackAttemptAt <= 0 ? Number.POSITIVE_INFINITY : input.now - input.lastFallbackAttemptAt;
  return since >= gap;
}

/** Burst ends once Tesla reports a live Charging session (Starting keeps polling). */
export function plugInBurstComplete(chargingState: string): boolean {
  return chargingState === "Charging";
}

/**
 * True when the last successful read is enough to command amps during burst
 * or right after charge_start (optimistic Starting counts).
 */
export function controlStateFreshForSession(vehicle: { chargingState: string } | null | undefined): boolean {
  if (!vehicle) return false;
  return chargingSessionActive(vehicle.chargingState);
}

/** Skip the amp-change interval during burst while still at the configured start rate. */
export function plugInBurstAmpGapBypass(input: {
  plugInBurstActive: boolean;
  targetAmps: number;
  lastCommandedAmps: number | null;
  minChargeAmps: number;
}): boolean {
  if (!input.plugInBurstActive) return false;
  const target = Math.round(input.targetAmps);
  if (target > Math.round(input.minChargeAmps)) return false;
  if (input.lastCommandedAmps === null) return true;
  return Math.round(input.lastCommandedAmps) <= Math.round(input.minChargeAmps);
}

export function ampSendGapOpen(input: {
  now: number;
  lastAmpCommandAt: number;
  lastAmpAcceptedAt: number;
  commandMinIntervalMs: number;
  ampChangeMinIntervalMs: number;
  commandFailureBackoffMs: number;
  targetAmps: number;
  lastCommandedAmps: number | null;
  lastAmpAttemptSucceeded: boolean;
  sessionBundleOpen: boolean;
  explicitSession: boolean;
  plugInBurstActive?: boolean;
  minChargeAmps?: number;
  reportedAmps?: number;
}): boolean {
  if (input.explicitSession || input.sessionBundleOpen) return true;
  if (input.plugInBurstActive && input.minChargeAmps !== undefined) {
    if (
      plugInBurstAmpGapBypass({
        plugInBurstActive: true,
        targetAmps: input.targetAmps,
        lastCommandedAmps: input.lastCommandedAmps,
        minChargeAmps: input.minChargeAmps,
      })
    ) {
      return true;
    }
  }
  if (input.plugInBurstActive && !ampCommandIsIdenticalRepeat(input.targetAmps, input.lastCommandedAmps)) {
    return true;
  }
  if (ampCommandIsIdenticalRepeat(input.targetAmps, input.lastCommandedAmps)) {
    return commandGapElapsed(input.now, input.lastAmpCommandAt, input.commandMinIntervalMs);
  }
  if (!input.lastAmpAttemptSucceeded && input.lastAmpCommandAt > 0) {
    return commandGapElapsed(input.now, input.lastAmpCommandAt, input.commandFailureBackoffMs);
  }
  if (ampCommandIsLowering(input.targetAmps, input.reportedAmps ?? Number.NaN, input.lastCommandedAmps)) {
    return true;
  }
  return commandGapElapsed(input.now, input.lastAmpAcceptedAt, input.ampChangeMinIntervalMs);
}

export function startStopSendGapOpen(input: {
  now: number;
  lastCommandAt: number;
  commandMinIntervalMs: number;
  commandFailureBackoffMs: number;
  lastAttemptSucceeded: boolean;
  sessionBundleOpen: boolean;
  explicitSession: boolean;
}): boolean {
  if (input.explicitSession || input.sessionBundleOpen) return true;
  const gapMs = input.lastAttemptSucceeded ? input.commandMinIntervalMs : input.commandFailureBackoffMs;
  return commandGapElapsed(input.now, input.lastCommandAt, gapMs);
}

export function budgetBlocksPaidCalls(input: {
  mode: "auto" | "on" | "off";
  now: number;
  budgetUntil: number;
  sessionCredit: boolean;
  sessionBundleOpen: boolean;
}): boolean {
  if (input.mode === "off") return false;
  const hold = input.mode === "on" || input.budgetUntil > input.now;
  if (!hold) return false;
  return !input.sessionCredit && !input.sessionBundleOpen;
}

/** Client-side fetch timeout or HTTP 408 whose body is only a transient timeout (not asleep/offline). */
export function isVehicleDataTransientTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/timed out after/i.test(err.message)) return true;
  const status = (err as { status?: number }).status;
  const msg = err.message.toLowerCase();
  if (status === 504) return true;
  if (msg.includes("http 504")) return true;
  if (status === 408 || msg.includes("http 408")) {
    if (/\btimeout\b/.test(msg) && !/offline|asleep|unavailable|could not wake/i.test(msg)) return true;
  }
  return false;
}

/** Vehicle is offline, deep-asleep, or otherwise unavailable — not a mere HTTP timeout. */
export function isVehicleDataAsleep(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (isVehicleDataTransientTimeout(err)) return false;
  const status = (err as { status?: number }).status;
  if (status === 408) return true;
  const msg = err.message.toLowerCase();
  if (/asleep|vehicle unavailable|could not wake|offline or asleep/i.test(msg)) return true;
  if (msg.includes("http 408")) return true;
  if ((status === 500 || msg.includes("http 500")) && /offline|asleep|unavailable/.test(msg)) return true;
  return false;
}

export function isVehicleDataUnreachable(err: unknown): boolean {
  return isVehicleDataTransientTimeout(err) || isVehicleDataAsleep(err);
}

/** Latch vehicleDataPaused only for asleep/unavailable — transient timeouts retry on the recovery gap. */
export function shouldPauseVehicleDataAfterError(err: unknown): boolean {
  if (isVehicleDataTransientTimeout(err)) return false;
  if (!(err instanceof Error)) return true;
  if (isVehicleDataAsleep(err)) return true;
  const status = (err as { status?: number }).status;
  if (status !== undefined && status >= 400) return true;
  if (/vehicle unavailable|could not wake/i.test(err.message.toLowerCase())) return true;
  return true;
}

export function surplusReadyToStart(input: {
  surplusW: number;
  minSurplusStartW: number;
  aboveStartThresholdCount: number;
  stableCyclesToStart: number;
}): boolean {
  if (input.surplusW < input.minSurplusStartW) return false;
  return input.aboveStartThresholdCount >= input.stableCyclesToStart;
}

export function wakeRetryGapOpen(now: number, lastWakeAttemptAt: number, wakeRetryGapMs: number): boolean {
  if (lastWakeAttemptAt <= 0) return true;
  return now - lastWakeAttemptAt >= Math.max(wakeRetryGapMs, 1);
}

/** Dashboard notice after automatic wake_up gives up. */
export function wakeFailedNotice(maxAttempts: number): string {
  const n = Math.max(1, Math.round(maxAttempts));
  return `Car didn't wake after ${n} attempts — check car signal or Tesla app, then toggle Solar Off/On to retry.`;
}

export function vehicleDataDayKey(nowMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs));
}

export function dailyVehicleDataCapReached(countToday: number, dailyCap: number): boolean {
  if (dailyCap <= 0) return false;
  return countToday >= dailyCap;
}

export interface ChargeStartConfirmInput {
  now: number;
  pending: boolean;
  attempts: number;
  firstAttemptAt: number;
  lastFallbackAttemptAt: number;
  recoveryPollMs: number;
  maxAttempts: number;
  maxDurationMs: number;
}

/** Whether charge_start confirmation may spend another vehicle_data (gap + cap). */
export function chargeStartConfirmShouldPoll(
  input: ChargeStartConfirmInput & { burstPollIntervalMs?: number }
): boolean {
  if (!input.pending) return false;
  if (input.attempts >= input.maxAttempts) return false;
  if (input.firstAttemptAt > 0 && input.now - input.firstAttemptAt > input.maxDurationMs) return false;
  const gap = Math.max(input.burstPollIntervalMs ?? input.recoveryPollMs, 1);
  const since =
    input.lastFallbackAttemptAt <= 0 ? Number.POSITIVE_INFINITY : input.now - input.lastFallbackAttemptAt;
  return since >= gap;
}

export function chargeStartConfirmCapReached(input: ChargeStartConfirmInput): boolean {
  if (!input.pending) return false;
  if (input.attempts >= input.maxAttempts) return true;
  if (input.firstAttemptAt > 0 && input.now - input.firstAttemptAt > input.maxDurationMs) return true;
  return false;
}

/** Skip paid vehicle_data when streaming or last snapshot says unplugged / away. */
export function shouldSkipVehicleDataPoll(input: {
  telemetryHint?: { pluggedIn: boolean; chargingState: string; lastSeenAt: Date } | null;
  telemetryStaleMs: number;
  now: number;
  lastPolled?: { pluggedIn: boolean; chargingState: string; timestamp: Date } | null;
  recoveryPollMs: number;
}): boolean {
  const hint = input.telemetryHint;
  if (hint && input.now - hint.lastSeenAt.getTime() <= input.telemetryStaleMs) {
    if (!hint.pluggedIn || hint.chargingState === "Disconnected") return true;
  }
  const last = input.lastPolled;
  if (last && !last.pluggedIn) {
    const age = input.now - new Date(last.timestamp).getTime();
    if (age >= -5_000 && age <= input.recoveryPollMs) return true;
  }
  if (last?.chargingState === "Disconnected") {
    const age = input.now - new Date(last.timestamp).getTime();
    if (age >= -5_000 && age <= input.recoveryPollMs) return true;
  }
  return false;
}

/** Fresh telemetry shows the car is plugged in — may contact vehicle_data again. */
export function telemetryResumesVehicleDataPoll(
  hint: { pluggedIn: boolean; chargingState: string; lastSeenAt: Date } | undefined,
  now: number,
  telemetryStaleMs: number
): boolean {
  if (!hint) return false;
  if (now - hint.lastSeenAt.getTime() > telemetryStaleMs) return false;
  return hint.pluggedIn && hint.chargingState !== "Disconnected";
}

export interface RecoveryPlanInput {
  now: number;
  solarEnabled: boolean;
  telemetryFresh: boolean;
  lastFallbackAttemptAt: number;
  lastWakeAttemptAt: number;
  /** Failures since the last successful vehicle_data. Wake stays off once this is > 0. */
  consecutiveFailures: number;
  recoveryPollMs: number;
  rateLimitedUntil: number;
  authPausedUntil?: number;
  budgetBlocked: boolean;
  /**
   * User just turned solar on, or switched vehicle, and telemetry has no
   * fresh hint. One immediate vehicle_data poll inside the recovery gap.
   * The wake that may follow that probe is decided in pollForRecovery.
   */
  sessionProbePending: boolean;
  /** Set after a hold. The next probe must not call wake_up. */
  suppressWake?: boolean;
  /** Last snapshot already showed the car online or charging. */
  knownAwake?: boolean;
  quietHours: boolean;
  /** Car-available surplus (surplusW + EV draw) meets minPollSurplusW. */
  surplusPollReady: boolean;
  /** When the budget hold ends. 0 if the hold is indefinite (mode forced on). */
  budgetUntil: number;
  /**
   * After vehicle_data fails because the car is asleep/offline, automatic
   * polls stop until telemetry, a wake attempt, or the owner turns solar on.
   * Transient HTTP timeouts do not set this flag.
   */
  vehicleDataPaused?: boolean;
  /** Solar surplus has met the same threshold used for charge_start. */
  surplusStartReady?: boolean;
  /** Stop further wake_up after unplugged / charge-complete until state changes. */
  wakeSuppressed?: boolean;
  wakeRetryGapMs?: number;
}

export interface RecoveryPlan {
  shouldPoll: boolean;
  shouldWake: boolean;
  wait: TeslaWait;
  nextAttemptAt: number | null;
}

/**
 * Direct vehicle_data schedule while telemetry is stale. Never wakes the car.
 * After a failed read, polls stop until telemetry or a user enable (`sessionProbePending`).
 */
export function planRecovery(input: RecoveryPlanInput): RecoveryPlan {
  if (input.rateLimitedUntil > input.now) {
    return {
      shouldPoll: false,
      shouldWake: false,
      wait: "rate_limited",
      nextAttemptAt: input.rateLimitedUntil,
    };
  }
  if ((input.authPausedUntil ?? 0) > input.now) {
    return {
      shouldPoll: false,
      shouldWake: false,
      wait: "auth",
      nextAttemptAt: input.authPausedUntil ?? null,
    };
  }
  if (input.budgetBlocked) {
    return {
      shouldPoll: false,
      shouldWake: false,
      wait: "budget",
      nextAttemptAt: input.budgetUntil > input.now ? input.budgetUntil : null,
    };
  }
  if (input.quietHours || !input.solarEnabled || input.telemetryFresh) {
    return {
      shouldPoll: false,
      shouldWake: false,
      wait: input.quietHours ? "quiet_hours" : "none",
      nextAttemptAt: null,
    };
  }

  if (!input.surplusPollReady) {
    return {
      shouldPoll: false,
      shouldWake: false,
      wait: "low_solar",
      nextAttemptAt: null,
    };
  }

  if (input.vehicleDataPaused && !input.sessionProbePending) {
    return {
      shouldPoll: false,
      shouldWake: false,
      wait: "asleep",
      nextAttemptAt: null,
    };
  }

  const gap = Math.max(input.recoveryPollMs, 1);
  const sincePoll =
    input.lastFallbackAttemptAt <= 0 ? Number.POSITIVE_INFINITY : input.now - input.lastFallbackAttemptAt;
  const pollDue = input.sessionProbePending || sincePoll >= gap;

  let wait: TeslaWait = "none";
  if (!pollDue && input.consecutiveFailures > 0) wait = "asleep";

  return {
    shouldPoll: pollDue,
    shouldWake: false,
    wait,
    nextAttemptAt: pollDue ? input.now : null,
  };
}

/**
 * wake_up while solar charging is On and the car is asleep. Retry gap,
 * attempt cap, surplus, quiet hours, unplugged, and Tesla holds still apply.
 * could_not_wake_buses command retries never call this.
 */
export function shouldWakeAfterAsleepMiss(input: {
  now: number;
  solarEnabled: boolean;
  quietHours: boolean;
  surplusPollReady: boolean;
  budgetBlocked: boolean;
  rateLimitedUntil: number;
  authPausedUntil?: number;
  suppressWake?: boolean;
  wakeSuppressed?: boolean;
  surplusStartReady: boolean;
  lastWakeAttemptAt: number;
  wakeRetryGapMs: number;
  wakeFailedAttempts: number;
  wakeMaxAttempts: number;
  vehicleDataPaused: boolean;
  /** Last snapshot says the cable is out. */
  knownUnplugged?: boolean;
}): boolean {
  if (!input.solarEnabled) return false;
  if (input.knownUnplugged) return false;
  if (input.quietHours) return false;
  if (!input.surplusPollReady) return false;
  if (input.rateLimitedUntil > input.now || (input.authPausedUntil ?? 0) > input.now) return false;
  if (input.budgetBlocked) return false;
  if (input.suppressWake || input.wakeSuppressed) return false;
  if (input.wakeFailedAttempts >= Math.max(input.wakeMaxAttempts, 1)) return false;
  return wakeRetryGapOpen(input.now, input.lastWakeAttemptAt, input.wakeRetryGapMs);
}

/** True when a vehicle_data / telemetry snapshot shows the car is online. */
export function chargeSnapshotIsAwake(vehicle: {
  chargingState?: string | null;
  chargerVoltage?: number | null;
  chargerActualCurrent?: number | null;
} | null | undefined): boolean {
  if (!vehicle) return false;
  const state = vehicle.chargingState ?? "";
  if (state === "Charging" || state === "Starting") return true;
  const volts = Number(vehicle.chargerVoltage) || 0;
  const amps = Number(vehicle.chargerActualCurrent) || 0;
  if (volts > 0 && amps > 0) return true;
  return state === "Stopped" || state === "Complete" || state === "NoPower" || state === "Disconnected";
}
