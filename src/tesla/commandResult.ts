/**
 * Tesla Fleet API and tesla-http-proxy both answer vehicle commands with
 * HTTP 200 when the car rejects the command. The rejection is in the body:
 * `{ "response": { "result": false, "reason": "..." } }`. Older proxy
 * builds put that text in `string` instead of `reason`. A missing result
 * is not treated as a failure — only an explicit false is.
 */
export function teslaCommandFailureReason(commandName: string, body: unknown): string | null {
  if (!body || typeof body !== "object") return null;

  const record = body as {
    response?: { result?: boolean; reason?: string; string?: string };
    error?: string;
    error_description?: string;
  };
  const response = record.response;
  if (!response || typeof response !== "object" || response.result !== false) return null;

  const reason =
    text(response.reason) || text(response.string) || text(record.error_description) || text(record.error) || "unknown reason";

  return `Tesla rejected ${commandName}: ${reason}`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Raw Tesla `reason` / legacy `string` when `response.result` is false. */
export function teslaCommandRejectionText(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const record = body as {
    response?: { reason?: string; string?: string };
    error?: string;
    error_description?: string;
  };
  const response = record.response;
  return (
    text(response?.reason) ||
    text(response?.string) ||
    text(record.error_description) ||
    text(record.error) ||
    ""
  );
}

function idempotentChargeCommandSuccess(commandName: string, reasonText: string): boolean {
  const reason = reasonText.toLowerCase();
  if (commandName === "charge_stop") return reason === "not_charging";
  if (commandName === "charge_start") return reason === "charging" || reason === "is_charging";
  if (commandName === "set_charging_amps") return reason === "requested";
  return false;
}

export type TeslaCommandEvaluation =
  | { accepted: true; idempotentReason?: string }
  | { accepted: false; failure: string };

/**
 * HTTP 200 with `result: false` is either a real rejection, or an idempotent
 * "already in desired state" response that should not fail the caller.
 */
export function evaluateTeslaCommandResult(commandName: string, body: unknown): TeslaCommandEvaluation {
  const failure = teslaCommandFailureReason(commandName, body);
  if (!failure) return { accepted: true };
  const reasonText = teslaCommandRejectionText(body);
  if (idempotentChargeCommandSuccess(commandName, reasonText)) {
    return { accepted: true, idempotentReason: reasonText };
  }
  return { accepted: false, failure };
}
