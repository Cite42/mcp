/**
 * Thin fetch wrapper around the Cite42 public REST API.
 *
 * Credentials come from EITHER a CLI flag or an env var, so users can configure the server in
 * whichever form their MCP client makes easiest:
 *   - flag: `npx @cite42/mcp --api-key=cite42_live_... [--api-base=...]`  (Stripe-style; one flat
 *           line in the client's `args`)
 *   - env:  `CITE42_API_KEY` / `CITE42_API_BASE`  (set in the client config's `env` block)
 * The flag wins when both are present. Most code clients (Cursor, Claude Code, VS Code) take the
 * arg form; the env form still works everywhere.
 */

const DEFAULT_BASE_URL = 'https://www.cite42.dev/api/v1';
/** Same wording as the hosted server's FUNDS_LOCATION: the dashboard home, not the checkout page. */
const FUNDS_LOCATION = 'the Cite42 dashboard at https://www.cite42.dev/app';

/** 1,000 ledger units are one credit. */
export function toCredits(micro: number): number {
  return micro / 1_000;
}

/** "13 credits", "1 credit", "0.5 credits": the unit every sentence uses. */
export function creditsText(micro: number): string {
  const credits = toCredits(micro);
  return `${credits.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${credits === 1 ? 'credit' : 'credits'}`;
}

/** The monthly plan in GET /v1/usage: null without one, and missing from an API that predates it. */
export interface UsagePlan {
  name: string;
  creditsPerMonth: number;
  status: string;
  periodEnd: string | null;
  endsAtPeriodEnd: boolean;
  nextPlan: string | null;
  creditsLeft: number;
}

const planDay = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });

/** Same block as the hosted server's: one total in credits, and what it is made of. */
export function toCite42Balance(micro: number, plan?: UsagePlan | null) {
  // A renewal that is not paid yet has passed its date, and the reset waits for the payment.
  const day = plan?.periodEnd && !['PAST_DUE', 'UNPAID'].includes(plan.status) ? planDay.format(new Date(plan.periodEnd)) : null;
  const resets = plan && day ? ` Plan credits ${plan.endsAtPeriodEnd ? 'end' : 'reset'} ${day}; top-up credits never expire.` : '';
  return {
    cite42Billing: {
      remainingCredits: toCredits(micro),
      ...(plan
        ? { planCreditsLeft: plan.creditsLeft, topUpCreditsLeft: Math.max(0, toCredits(micro - Math.round(plan.creditsLeft * 1_000))) }
        : {}),
      ...(plan === undefined
        ? {}
        : {
            monthlyPlan: plan && {
              name: plan.name,
              creditsPerMonth: plan.creditsPerMonth,
              status: plan.status,
              ...(plan.periodEnd ? { [plan.endsAtPeriodEnd ? 'endsOn' : 'creditsResetOn']: plan.periodEnd.slice(0, 10) } : {}),
              ...(plan.nextPlan ? { nextPlan: plan.nextPlan } : {}),
            },
          }),
      message: `Cite42 balance: ${creditsText(micro)} left.${resets} This balance check was free.`,
    },
  };
}

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A tracker's commitment block, as opposed to a metered call's billing block.
 *
 * Two different things arrive under `billing`: what one call just cost, and whether a recurring
 * schedule is funded. This one is what the tracker tools tell the agent to relay, so it must
 * survive.
 */
function isTrackerCommitment(billing: Record<string, unknown>): boolean {
  return (
    typeof billing.balanceMicro === 'number' && typeof billing.costMicroPerRun === 'number'
  );
}

/**
 * MCP clients receive a clearly branded summary instead of the REST billing block, so a host never
 * presents Cite42 credits as its own (for example, a Claude or model-provider balance). Credits
 * only: a model shown dollars beside them quotes dollars, which are wrong for plan credits.
 */
export function toCite42McpResult(value: unknown): unknown {
  if (!isJsonObject(value)) return value;

  const { billing, warning, ...result } = value;
  if (!isJsonObject(billing)) return value;

  // Tracker activation carries runsDryAt and coversNextRun — the only place an agent can learn
  // whether a schedule it just started is actually funded. Dropping it as an unrecognized billing
  // block left the tool promising numbers the client never received.
  if (isTrackerCommitment(billing)) return { ...result, billing };

  const cost = isJsonObject(billing.cost) ? billing.cost.microCredits : undefined;
  const balance = isJsonObject(billing.balance) ? billing.balance.microCredits : undefined;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || typeof balance !== 'number' || !Number.isFinite(balance)) {
    // Never pass an unbranded REST billing block through an MCP result, even if it is malformed.
    return result;
  }

  const originalCost = isJsonObject(billing.originalCost) ? billing.originalCost.microCredits : undefined;
  const replay = typeof result.replayOf === 'string' && typeof originalCost === 'number' && Number.isFinite(originalCost);
  const lowBalanceNotice = typeof warning === 'string' ? ' Cite42 credits are running low.' : '';
  const cite42Billing = {
    chargedCredits: toCredits(cost),
    remainingCredits: toCredits(balance),
    ...(replay ? { originalChargedCredits: toCredits(originalCost) } : {}),
    message: (replay
      ? `Replay of an identical request from the last 2 minutes. This attempt was free; ` +
        `${creditsText(originalCost)} ${toCredits(originalCost) === 1 ? 'was' : 'were'} charged once, by the original Cite42 call.`
      : `Cite42: ${creditsText(cost)} used; ${creditsText(balance)} left.`) + lowBalanceNotice,
  };

  return { ...result, cite42Billing };
}

/** Mirrors HIDDEN_MONEY_FIELDS and MEASURED_FIELDS in apps/web/src/shared/lib/mcp-credits.ts. */
const HIDDEN_MONEY_FIELDS: ReadonlySet<string> = new Set([
  'currency',
  'estimatedCostUsdPerRun', 'maxCostUsdPerRun',
  'estimatedCostUsd', 'billedCostUsd',
  'balanceUsd', 'costUsdPerRun', 'committedDailyBurnUsd', 'estimatedWeeklyTrackerSpendUsd',
  'estimatedCostMicro', 'billedCostMicro', 'balanceMicro', 'costMicroPerRun', 'committedDailyBurnMicro',
]);
const MEASURED_FIELDS: ReadonlySet<string> = new Set(['input', 'result', 'delta', 'metrics', 'modelProvenance']);

/** A tracker result with its money in credits only; what the tracker measured is left as it is. */
export function creditsOnly(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(creditsOnly);
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !HIDDEN_MONEY_FIELDS.has(key))
      .map(([key, entry]) => [key, MEASURED_FIELDS.has(key) ? entry : creditsOnly(entry)])
  );
}

function resultFor(path: string, body: unknown): unknown {
  const result = toCite42McpResult(body);
  return path.startsWith('/trackers') ? creditsOnly(result) : result;
}

function errorMessageForMcp(status: number, path: string, body: string): string {
  try {
    const payload: unknown = JSON.parse(body);
    if (isJsonObject(payload) && isJsonObject(payload.error) && typeof payload.error.code === 'string') {
      if (payload.error.code === 'daily_limit_exceeded' || payload.error.code === 'monthly_limit_exceeded') {
        return `Cite42 spending limit reached. Change it in ${FUNDS_LOCATION}.`;
      }
      if (payload.error.code === 'insufficient_credits') {
        return `Not enough Cite42 credits. Add credits in ${FUNDS_LOCATION}.`;
      }
    }
  } catch {
    // Fall through to the API response below; its text is useful for validation failures.
  }
  return `Cite42 API ${status} ${path}: ${body}`;
}

/** Read a `--name=value` (or `--name value`) flag from argv, or undefined if absent. */
function readFlag(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}` && i + 1 < argv.length) return argv[i + 1];
  }
  return undefined;
}

/** The configured API key from the `--api-key` flag or `CITE42_API_KEY`, or undefined if absent. */
export function resolveApiKey(): string | undefined {
  return readFlag('api-key') ?? process.env.CITE42_API_KEY;
}

function getApiKey(): string {
  const key = resolveApiKey();
  if (!key) {
    throw new Error(
      'No Cite42 API key found. Pass --api-key=cite42_live_... in the server args, or set the ' +
        'CITE42_API_KEY environment variable in your MCP client config.'
    );
  }
  return key;
}

function getBaseUrl(): string {
  return readFlag('api-base') ?? process.env.CITE42_API_BASE ?? DEFAULT_BASE_URL;
}

export async function aivPost<T = unknown>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return aivWrite<T>('POST', path, body, signal);
}

export async function aivPatch<T = unknown>(path: string, body: unknown): Promise<T> {
  return aivWrite<T>('PATCH', path, body);
}

export async function aivDelete<T = unknown>(path: string): Promise<T> {
  const url = `${getBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${getApiKey()}` },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(errorMessageForMcp(res.status, path, body));
  }

  return resultFor(path, await res.json()) as T;
}

async function aivWrite<T>(method: 'POST' | 'PATCH', path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const url = `${getBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getApiKey()}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(errorMessageForMcp(res.status, path, text));
  }

  return resultFor(path, await res.json()) as T;
}

export async function aivGet<T = unknown>(path: string): Promise<T> {
  const url = `${getBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${getApiKey()}` },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(errorMessageForMcp(res.status, path, text));
  }

  return resultFor(path, await res.json()) as T;
}
