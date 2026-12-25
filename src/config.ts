import "dotenv/config";
import { z } from "zod";

const numeric = () =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? undefined : Number(v)));

const schema = z.object({
  PORT: numeric().default("3000"),
  LOG_LEVEL: z.string().default("info"),

  // One control tick. Start/stop stable cycles are counted in ticks, so
  // the default one-tick stop is one minute. A VM .env value overrides this
  // (the live host has used 30000).
  POLL_INTERVAL_MS: numeric().default("60000"),
  MIN_SURPLUS_START_W: numeric().default("1200"),
  CHARGER_VOLTAGE: numeric().default("240"),
  CHARGER_PHASES: numeric().default("1"),
  MIN_CHARGE_AMPS: numeric().default("5"),
  MAX_CHARGE_AMPS: numeric().default("32"),
  STABLE_CYCLES_TO_START: numeric().default("2"),
  // One low-solar poll stops charging for whichever car is selected.
  // Missing or stale fleet telemetry does not add a second cycle.
  // A VM .env value overrides this default (the live host has used 2).
  STABLE_CYCLES_TO_STOP: numeric().default("1"),
  // Optional override for the minimum car-available solar surplus (watts)
  // required before spending paid Tesla vehicle_data polls. When unset,
  // defaults to MIN_CHARGE_AMPS * CHARGER_VOLTAGE * CHARGER_PHASES (minimum
  // charge power — same bar as ampsAvailable).
  SOLAR_MIN_POLL_SURPLUS_W: numeric().optional(),

  GOODWE_SEMS_ACCOUNT: z.string().min(1),
  GOODWE_SEMS_PASSWORD: z.string().min(1),
  GOODWE_STATION_ID: z.string().min(1),
  // Classic portal. Live watts come from SEMS+; this URL is the fallback.
  GOODWE_SEMS_BASE_URL: z.string().default("https://www.semsportal.com/api"),
  // Optional. Unset (or a classic portal URL above) uses the AU SEMS+ web origin.
  GOODWE_SEMS_PLUS_WEB_ORIGIN: z.string().optional(),

  TESLA_FLEET_API_BASE_URL: z.string().default("https://fleet-api.prd.na.vehicle-command.psf.tesla.com"),
  // Fleet token endpoint. Do not point this at auth.tesla.com — that host
  // WAF-blocks the VM and the 403 was misread as a 30-minute vehicle rate limit.
  TESLA_AUTH_URL: z.string().default("https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token"),
  TESLA_CLIENT_ID: z.string().min(1),
  TESLA_CLIENT_SECRET: z.string().min(1),
  TESLA_REFRESH_TOKEN: z.string().min(1),
  // Optional: file path where a rotated refresh_token (see tesla/client.ts)
  // gets persisted. If the file exists, its contents win over
  // TESLA_REFRESH_TOKEN above at startup, since .env only reflects
  // whatever was valid at initial setup. Strongly recommended - without
  // it, a rotated token can only ever be used in-memory for the current
  // process lifetime, and the next restart falls back to the stale .env
  // value and fails outright.
  TESLA_REFRESH_TOKEN_PATH: z.string().optional(),
  // Optional bootstrap only. The dashboard selection is persisted to
  // .active-vehicle.json and wins on restart. Do not treat this as the
  // live car — an empty / unset value leaves selection unset until the UI
  // picks one (never auto-select Model 3 or the first listed vehicle).
  TESLA_VEHICLE_TAG: z.string().optional().default(""),
  // Optional: local tesla-http-proxy URL for vehicles that require Tesla's
  // signed Vehicle Command Protocol (anything except pre-2021 Model S/X).
  // When set, command calls (start/stop charging, set amps) route through
  // it instead of hitting the Fleet API directly; reads still go direct.
  TESLA_COMMAND_PROXY_URL: z.string().optional(),
  // Optional: path to the fleet-telemetry server's logger-dispatcher output
  // (see README's Fleet Telemetry section). When set, the controller uses
  // pushed state instead of polling vehicle_data every cycle. Leave unset
  // to keep the old always-poll behavior.
  TESLA_TELEMETRY_LOG_PATH: z.string().optional(),
  // Optional second log source, tailed the same way - fleet-telemetry's
  // actual record_payload activity data has been observed landing on its
  // pm2 *error* log rather than the "out" log pointed to above. Set this
  // to that error log path (see README) so ingest isn't dependent on
  // guessing which stream carries the real data.
  TESLA_TELEMETRY_ERROR_LOG_PATH: z.string().optional(),
  // How long a telemetry hint is trusted before it's considered stale and
  // the controller falls back to a direct poll.
  TESLA_TELEMETRY_STALE_MS: numeric().default("600000"),
  // Tighter staleness threshold specifically for the charging-power fields
  // (ChargeAmps/ACChargingPower) trusted during an active charging session -
  // shorter than TESLA_TELEMETRY_STALE_MS because the ramp loop needs a
  // recent reading to charge accurately, not just "the vehicle is still
  // around". If exceeded while chargingState says "Charging", the
  // controller may poll once per TESLA_TELEMETRY_RECOVERY_POLL_MS, not
  // every control cycle — Data calls are billed.
  TESLA_TELEMETRY_CHARGING_STALE_MS: numeric().default("90000"),
  // Minimum gap between direct recovery polls while telemetry is stale, so
  // a vehicle that's offline/deep-asleep doesn't get polled every cycle.
  TESLA_TELEMETRY_RECOVERY_POLL_MS: numeric().default("300000"),
  // Automatic wake_up while solar charging is On: at most this many tries,
  // then stop and show a dashboard notice until Solar Off/On, a vehicle
  // switch, or the car comes online.
  TESLA_WAKE_MAX_ATTEMPTS: numeric().default("3"),
  // Minimum gap between those automatic wake_up attempts (default 30 s,
  // matching the live 30 s control loop).
  TESLA_WAKE_RETRY_GAP_MS: numeric().default("30000"),
  // After wake_up reports the car is still asleep/offline, wait this long
  // before the next vehicle_data poll. Bounded by TESLA_WAKE_POLL_MAX_MS.
  TESLA_WAKE_POLL_RETRY_MS: numeric().default("7000"),
  TESLA_WAKE_POLL_MAX_MS: numeric().default("20000"),
  // How long to stop calling Tesla entirely after a non-billing 403
  // (account block / auth-edge). Do not shorten this. The timestamp is
  // written to TESLA_HOLDS_PATH so a pm2 restart cannot clear it and
  // immediately wake_up again. A plain 429 uses the shorter transient
  // cooldown below; EXCEEDED_LIMIT / 402 use the billing hold instead.
  TESLA_RATE_LIMIT_COOLDOWN_MS: numeric().default("1800000"),
  // Transient HTTP 429 only. One vehicle_data probe after this, not a wake.
  // Persisted the same way so a restart does not start a fresh timer.
  TESLA_TRANSIENT_RATE_LIMIT_COOLDOWN_MS: numeric().default("300000"),
  // Akamai/HTML "Access Denied" on the token endpoint. Short, persisted,
  // and labeled as auth — not the 30-minute vehicle rate-limit hold.
  TESLA_AUTH_FAILURE_COOLDOWN_MS: numeric().default("120000"),
  // Minimum gap between repeated charge_start / charge_stop, and between
  // set_charging_amps when the integer target matches the last amps Tesla
  // accepted (reported amps may still lag).
  TESLA_COMMAND_MIN_INTERVAL_MS: numeric().default("300000"),
  // Minimum gap between set_charging_amps *raises* when the integer target
  // differs from the last amps Tesla accepted (measured from that acceptance).
  // Lowering is applied on the next control tick and is not held by this gap.
  TESLA_AMP_CHANGE_MIN_INTERVAL_MS: numeric().default("30000"),
  // After a failed start/stop/amp command, wait this long before retrying
  // (success-path identical repeats use TESLA_COMMAND_MIN_INTERVAL_MS).
  TESLA_COMMAND_FAILURE_BACKOFF_MS: numeric().default("45000"),
  // auto: normal telemetry control until Tesla reports a billing cap, then
  // pause paid calls for TESLA_API_BUDGET_COOLDOWN_MS. on: pause immediately
  // (use this for the rest of a month that's already over the $16 Fleet API
  // discount). off: never enter the billing hold (a billing 403 then uses
  // the rate-limit cooldown so the app still stops calling Tesla). Turning
  // solar on does not wake or probe while a hold is active.
  TESLA_API_BUDGET_MODE: z.enum(["auto", "on", "off"]).default("auto"),
  // How long `auto` mode stays paused after a billing-cap response (HTTP 402
  // or a billing error body). Longer than the 403/429 cooldown on purpose.
  TESLA_API_BUDGET_COOLDOWN_MS: numeric().default("21600000"),
  // Overnight window where the controller never contacts Tesla at all (no
  // polls, no wake_up, no commands). 24h "HH:MM" in QUIET_HOURS_TIMEZONE.
  // Defaults to 19:00-07:00 when unset. Set either variable to an empty
  // string to disable quiet hours entirely.
  QUIET_HOURS_START: z.string().optional(),
  QUIET_HOURS_END: z.string().optional(),
  // IANA zone name (e.g. "Australia/Sydney") - the server's own clock is
  // typically UTC (cloud VM), which isn't what "7pm" means to a person.
  QUIET_HOURS_TIMEZONE: z.string().default("Australia/Sydney"),
  // Hard cap on billed vehicle_data reads per calendar day (QUIET_HOURS_TIMEZONE).
  // After the cap, only fleet telemetry drives state until the next day. 0 = off.
  TESLA_VEHICLE_DATA_DAILY_CAP: numeric().default("60"),
  // Post charge_start confirmation: max attempts and wall time before giving up.
  TESLA_CHARGE_START_CONFIRM_MAX_ATTEMPTS: numeric().default("4"),
  TESLA_CHARGE_START_CONFIRM_MAX_MS: numeric().default("120000"),

  // Web Push (browser notifications, e.g. "charging complete"). Optional -
  // leave unset to disable the feature entirely. Generate with
  // `npx web-push generate-vapid-keys`.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  // Contact address Web Push services use to reach the sender if a
  // subscription is being abused - required by the spec, not shown to users.
  VAPID_SUBJECT: z.string().default("mailto:ashtonchan01@gmail.com"),
  PUSH_SUBSCRIPTIONS_PATH: z.string().default(".push-subscriptions.json"),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error("Invalid configuration:\n", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const env = parsed.data;

function resolveQuietHours(
  start: string | undefined,
  end: string | undefined
): { quietHoursStart?: string; quietHoursEnd?: string } {
  const startRaw = process.env.QUIET_HOURS_START;
  const endRaw = process.env.QUIET_HOURS_END;
  if (startRaw === "" || endRaw === "") return {};
  if (startRaw === undefined && endRaw === undefined) {
    return { quietHoursStart: "19:00", quietHoursEnd: "07:00" };
  }
  return {
    quietHoursStart: start ?? "19:00",
    quietHoursEnd: end ?? "07:00",
  };
}

const quietHours = resolveQuietHours(env.QUIET_HOURS_START, env.QUIET_HOURS_END);

const minPollSurplusW =
  env.SOLAR_MIN_POLL_SURPLUS_W ??
  env.MIN_CHARGE_AMPS! * env.CHARGER_VOLTAGE! * env.CHARGER_PHASES!;

export const config = {
  port: env.PORT!,
  logLevel: env.LOG_LEVEL,

  pollIntervalMs: env.POLL_INTERVAL_MS!,
  minSurplusStartW: env.MIN_SURPLUS_START_W!,
  chargerVoltage: env.CHARGER_VOLTAGE!,
  chargerPhases: env.CHARGER_PHASES!,
  minChargeAmps: env.MIN_CHARGE_AMPS!,
  maxChargeAmps: env.MAX_CHARGE_AMPS!,
  stableCyclesToStart: env.STABLE_CYCLES_TO_START!,
  stableCyclesToStop: env.STABLE_CYCLES_TO_STOP!,
  minPollSurplusW: minPollSurplusW,

  goodwe: {
    account: env.GOODWE_SEMS_ACCOUNT,
    password: env.GOODWE_SEMS_PASSWORD,
    stationId: env.GOODWE_STATION_ID,
    baseUrl: env.GOODWE_SEMS_BASE_URL,
    semsPlusWebOrigin: env.GOODWE_SEMS_PLUS_WEB_ORIGIN || undefined,
  },

  tesla: {
    baseUrl: env.TESLA_FLEET_API_BASE_URL,
    authUrl: env.TESLA_AUTH_URL,
    clientId: env.TESLA_CLIENT_ID,
    clientSecret: env.TESLA_CLIENT_SECRET,
    refreshToken: env.TESLA_REFRESH_TOKEN,
    refreshTokenPath: env.TESLA_REFRESH_TOKEN_PATH || undefined,
    vehicleTag: (env.TESLA_VEHICLE_TAG || "").trim(),
    commandProxyUrl: env.TESLA_COMMAND_PROXY_URL || undefined,
    telemetryLogPath: env.TESLA_TELEMETRY_LOG_PATH || undefined,
    telemetryErrorLogPath: env.TESLA_TELEMETRY_ERROR_LOG_PATH || undefined,
    telemetryStaleMs: env.TESLA_TELEMETRY_STALE_MS!,
    telemetryChargingStaleMs: env.TESLA_TELEMETRY_CHARGING_STALE_MS!,
    telemetryRecoveryPollMs: env.TESLA_TELEMETRY_RECOVERY_POLL_MS!,
    wakeMaxAttempts: env.TESLA_WAKE_MAX_ATTEMPTS!,
    wakeRetryGapMs: env.TESLA_WAKE_RETRY_GAP_MS!,
    wakePollRetryMs: env.TESLA_WAKE_POLL_RETRY_MS!,
    wakePollMaxMs: env.TESLA_WAKE_POLL_MAX_MS!,
    rateLimitCooldownMs: env.TESLA_RATE_LIMIT_COOLDOWN_MS!,
    transientRateLimitCooldownMs: env.TESLA_TRANSIENT_RATE_LIMIT_COOLDOWN_MS!,
    authFailureCooldownMs: env.TESLA_AUTH_FAILURE_COOLDOWN_MS!,
    commandMinIntervalMs: env.TESLA_COMMAND_MIN_INTERVAL_MS!,
    ampChangeMinIntervalMs: env.TESLA_AMP_CHANGE_MIN_INTERVAL_MS!,
    commandFailureBackoffMs: env.TESLA_COMMAND_FAILURE_BACKOFF_MS!,
    apiBudgetMode: env.TESLA_API_BUDGET_MODE,
    apiBudgetCooldownMs: env.TESLA_API_BUDGET_COOLDOWN_MS!,
    quietHoursStart: quietHours.quietHoursStart,
    quietHoursEnd: quietHours.quietHoursEnd,
    quietHoursTimezone: env.QUIET_HOURS_TIMEZONE,
    vehicleDataDailyCap: env.TESLA_VEHICLE_DATA_DAILY_CAP!,
    chargeStartConfirmMaxAttempts: env.TESLA_CHARGE_START_CONFIRM_MAX_ATTEMPTS!,
    chargeStartConfirmMaxMs: env.TESLA_CHARGE_START_CONFIRM_MAX_MS!,
  },

  push: {
    publicKey: env.VAPID_PUBLIC_KEY || undefined,
    privateKey: env.VAPID_PRIVATE_KEY || undefined,
    subject: env.VAPID_SUBJECT,
    subscriptionsPath: env.PUSH_SUBSCRIPTIONS_PATH,
  },
};
