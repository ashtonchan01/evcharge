import { logger } from "../util/logger.js";

const log = logger.child({ module: "tesla-command-retry" });

/** HTTP-200 command rejections that are worth retrying without wake_up. */
const TRANSIENT_VEHICLE_COMMAND_REASONS = new Set(["could_not_wake_buses"]);

export const VEHICLE_COMMAND_RETRY_DELAYS_MS = [3_000, 6_000, 10_000] as const;

const RETRYABLE_COMMANDS = new Set(["charge_start", "charge_stop", "set_charging_amps"]);

export function isTransientVehicleCommandReason(reason: string): boolean {
  return TRANSIENT_VEHICLE_COMMAND_REASONS.has(reason.trim().toLowerCase());
}

/** Parse `Tesla rejected <cmd>: <reason>` from a thrown TeslaApiError-shaped error. */
export function teslaApiErrorRejectionReason(message: string): string | null {
  const prefix = /^Tesla rejected [^:]+: (.+)$/i.exec(message.trim());
  return prefix?.[1]?.trim() ?? null;
}

function isTeslaCommandRejection(err: unknown): err is { status: number; message: string } {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: string }).name === "TeslaApiError" &&
    (err as { status: number }).status === 200 &&
    typeof (err as { message: string }).message === "string"
  );
}

export function isTransientVehicleCommandError(commandName: string, err: unknown): boolean {
  if (!isTeslaCommandRejection(err)) return false;
  if (!RETRYABLE_COMMANDS.has(commandName)) return false;
  const reason = teslaApiErrorRejectionReason(err.message);
  return reason !== null && isTransientVehicleCommandReason(reason);
}

type SleepFn = (ms: number) => Promise<void>;

const defaultSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Re-run a charge command when Tesla returns a transient buses-wake rejection.
 * Each attempt is a full command round-trip; wake_up is never invoked here.
 */
export async function withTransientVehicleCommandRetry(
  commandName: string,
  run: () => Promise<void>,
  opts?: { delaysMs?: readonly number[]; sleep?: SleepFn }
): Promise<void> {
  const delays = opts?.delaysMs ?? VEHICLE_COMMAND_RETRY_DELAYS_MS;
  const sleep = opts?.sleep ?? defaultSleep;
  let lastErr: unknown;
  const maxAttempts = delays.length + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await run();
      if (attempt > 1) {
        log.info({ command: commandName, attempt }, "Transient vehicle command succeeded after retry");
      }
      return;
    } catch (err) {
      lastErr = err;
      const canRetry = attempt < maxAttempts && isTransientVehicleCommandError(commandName, err);
      if (!canRetry) throw err;
      const reason = isTeslaCommandRejection(err) ? teslaApiErrorRejectionReason(err.message) : null;
      log.warn(
        { command: commandName, attempt, reason, retryInMs: delays[attempt - 1] },
        "Transient vehicle command rejection — retrying"
      );
      await sleep(delays[attempt - 1]!);
    }
  }
  throw lastErr;
}