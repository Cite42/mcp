/**
 * The REST client is the entire attack surface between a customer's MCP host and their Cite42
 * balance. Invariants: the bearer key is attached to every call, REST billing blocks are always
 * rebranded (or dropped) before a host sees them, and billing failures map to actionable errors.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  aivDelete,
  aivGet,
  aivPatch,
  aivPost,
  resolveApiKey,
  creditsOnly,
  toCite42Balance,
  toCite42McpResult,
} from './client.js';

const fetchMock = vi.fn();
const originalArgv = [...process.argv];

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('CITE42_API_KEY', 'cite42_live_test');
  vi.stubEnv('CITE42_API_BASE', '');
  process.env.CITE42_API_BASE = undefined as unknown as string;
  delete process.env.CITE42_API_BASE;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.argv = [...originalArgv];
});

function restResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('billing summary', () => {
  it('keeps the original charge on a free REST replay instead of reporting a free original call', () => {
    expect(toCite42McpResult({
      replayOf: 'req-1',
      replayNote: 'Identical request — not charged again.',
      billing: {
        cost: { microCredits: 0, usd: '0.00' },
        originalCost: { microCredits: 500, usd: '0.005' },
        balance: { microCredits: 123_001, usd: '1.23001' },
      },
      warning: 'Low balance',
    })).toMatchObject({
      replayOf: 'req-1',
      cite42Billing: {
        chargedCredits: 0, originalChargedCredits: 0.5, remainingCredits: 123.001,
        message: 'Replay of an identical request from the last 2 minutes. This attempt was free; ' +
          '0.5 credits were charged once, by the original Cite42 call. Cite42 credits are running low.',
      },
    });
  });

  it('says credits only and keeps the low-balance warning', () => {
    expect(toCite42McpResult({
      billing: { cost: { microCredits: 500 }, balance: { microCredits: 123_001 } },
      warning: 'Low balance',
    })).toEqual({
      cite42Billing: {
        chargedCredits: 0.5, remainingCredits: 123.001,
        message: 'Cite42: 0.5 credits used; 123 credits left. Cite42 credits are running low.',
      },
    });
  });
});

describe('toCite42McpResult', () => {
  it('replaces the REST billing block with branded Cite42 billing', () => {
    const branded = toCite42McpResult({
      answers: ['a'],
      billing: {
        cost: { microCredits: 22_000, usd: '0.22' },
        balance: { microCredits: 1_000_000, usd: '10.00' },
      },
    }) as Record<string, unknown>;

    expect(branded.billing).toBeUndefined();
    expect(branded.answers).toEqual(['a']);
    expect(branded.cite42Billing).toEqual({
      chargedCredits: 22,
      remainingCredits: 1_000,
      message: 'Cite42: 22 credits used; 1,000 credits left.',
    });
    // The block older versions returned; it must not come back beside this one.
    expect(branded.cite42Credits).toBeUndefined();
  });

  it('drops a malformed billing block instead of passing it through unbranded', () => {
    const branded = toCite42McpResult({
      answers: ['a'],
      billing: { cost: { microCredits: 'NaN-ish' }, balance: {} },
    }) as Record<string, unknown>;

    expect(branded.billing).toBeUndefined();
    expect(branded.cite42Billing).toBeUndefined();
    expect(branded.answers).toEqual(['a']);
  });

  it("keeps a tracker's commitment block, which the tools promise to relay", () => {
    const activated = toCite42McpResult({
      tracker: { id: 'trk_1', status: 'ACTIVE' },
      billing: {
        balanceMicro: 10_000_000,
        costMicroPerRun: 6_000,
        committedDailyBurnMicro: 857.14,
        runsDryAt: '2027-01-01T00:00:00.000Z',
        coversNextRun: true,
        autoTopUp: false,
      },
    }) as Record<string, unknown>;

    // Not the metered shape, so it must not be rebranded as a per-call charge either.
    expect(activated.cite42Billing).toBeUndefined();
    expect(activated.billing).toMatchObject({
      runsDryAt: '2027-01-01T00:00:00.000Z',
      coversNextRun: true,
      costMicroPerRun: 6_000,
    });
  });

  it('passes non-object and billing-free values through untouched', () => {
    expect(toCite42McpResult(42)).toBe(42);
    expect(toCite42McpResult(null)).toBeNull();
    expect(toCite42McpResult({ plain: true })).toEqual({ plain: true });
  });
});

describe('toCite42Balance', () => {
  const growth = {
    name: 'Growth', creditsPerMonth: 5_000, status: 'ACTIVE', periodEnd: '2027-01-25T10:00:00.000Z',
    endsAtPeriodEnd: false, nextPlan: null, creditsLeft: 4_740,
  };

  it('splits the total into plan and top-up credits and says when the plan ones reset', () => {
    expect(toCite42Balance(5_740_000, growth)).toEqual({
      cite42Billing: {
        remainingCredits: 5_740, planCreditsLeft: 4_740, topUpCreditsLeft: 1_000,
        monthlyPlan: { name: 'Growth', creditsPerMonth: 5_000, status: 'ACTIVE', creditsResetOn: '2027-01-25' },
        message: 'Cite42 balance: 5,740 credits left. Plan credits reset January 25; top-up credits never expire. This balance check was free.',
      },
    });
  });

  it('says a cancelled plan ends, and promises no reset while a payment is due', () => {
    const cancelled = toCite42Balance(5_740_000, { ...growth, endsAtPeriodEnd: true }).cite42Billing;
    expect(cancelled.monthlyPlan).toMatchObject({ endsOn: '2027-01-25' });
    expect(cancelled.message).toContain('Plan credits end January 25');
    expect(toCite42Balance(5_740_000, { ...growth, status: 'PAST_DUE' }).cite42Billing.message).not.toContain('January 25');
  });

  it('says there is no plan when the API says so, and nothing when an older API does not know plans', () => {
    expect(toCite42Balance(5_000, null).cite42Billing.monthlyPlan).toBeNull();
    expect(toCite42Balance(5_000).cite42Billing).not.toHaveProperty('monthlyPlan');
  });
});

describe('tracker results', () => {
  it('show credits only, keep the activation integer, and leave measured values alone', () => {
    const measured = { currency: 'USD', cpc: 4.2, billedCostMicro: 1 };
    expect(creditsOnly({
      tracker: { currency: 'USD', estimatedCostUsdPerRun: '0.65', estimatedCostCreditsPerRun: 65, estimatedCostMicroPerRun: 65_000 },
      runs: [{ billedCostUsd: '0.65', billedCostMicro: 65_000, billedCostCredits: 65, items: [{ result: measured }] }],
    })).toEqual({
      tracker: { estimatedCostCreditsPerRun: 65, estimatedCostMicroPerRun: 65_000 },
      runs: [{ billedCostCredits: 65, items: [{ result: measured }] }],
    });
  });

  it('are cleaned on tracker paths only', async () => {
    const body = { currency: 'USD', id: 'x' };
    fetchMock.mockImplementation(async () => restResponse(body));
    expect(await aivGet('/trackers')).toEqual({ id: 'x' });
    expect(await aivGet('/pricing')).toEqual(body);
  });
});

describe('resolveApiKey', () => {
  it('prefers the --api-key flag over the environment', () => {
    process.argv = [...originalArgv.slice(0, 2), '--api-key=cite42_live_flagged'];
    expect(resolveApiKey()).toBe('cite42_live_flagged');
  });

  it('falls back to CITE42_API_KEY', () => {
    expect(resolveApiKey()).toBe('cite42_live_test');
  });
});

describe('aivPost / aivGet', () => {
  it('POSTs to the default base with the bearer key and JSON body', async () => {
    fetchMock.mockResolvedValue(restResponse({ ok: true }));

    await aivPost('/search', { query: 'best crm' });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://www.cite42.dev/api/v1/search');
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer cite42_live_test');
    expect(headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({ query: 'best crm' });
  });

  it('normalizes paths without a leading slash', async () => {
    fetchMock.mockResolvedValue(restResponse({ ok: true }));
    await aivGet('usage');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://www.cite42.dev/api/v1/usage');
  });

  it('PATCHes tracker configuration through the same authenticated client', async () => {
    fetchMock.mockResolvedValue(restResponse({ tracker: { id: 'tracker_1' } }));

    await aivPatch('/trackers/tracker_1', { name: 'Updated tracker' });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://www.cite42.dev/api/v1/trackers/tracker_1');
    expect(init.method).toBe('PATCH');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer cite42_live_test');
    expect(JSON.parse(init.body as string)).toEqual({ name: 'Updated tracker' });
  });

  it('DELETEs a tracker through the same authenticated client without a request body', async () => {
    fetchMock.mockResolvedValue(restResponse({ deleted: true, trackerId: 'tracker_1' }));

    await expect(aivDelete('/trackers/tracker_1')).resolves.toEqual({
      deleted: true,
      trackerId: 'tracker_1',
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://www.cite42.dev/api/v1/trackers/tracker_1');
    expect(init.method).toBe('DELETE');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer cite42_live_test');
    expect(init.body).toBeUndefined();
  });

  it('brands billing on successful responses', async () => {
    fetchMock.mockResolvedValue(
      restResponse({
        billing: { cost: { microCredits: 5_000 }, balance: { microCredits: 95_000 } },
      })
    );

    const result = (await aivPost('/search', { query: 'q' })) as Record<string, unknown>;
    expect(result.cite42Billing).toMatchObject({ chargedCredits: 5, remainingCredits: 95 });
  });

  it('maps the legacy insufficient_credits code to an add-funds instruction', async () => {
    fetchMock.mockResolvedValue(
      restResponse({ error: { code: 'insufficient_credits', message: 'x' } }, 402)
    );
    await expect(aivPost('/search', { query: 'q' })).rejects.toThrow(
      'Not enough Cite42 credits. Add credits in the Cite42 dashboard at https://www.cite42.dev/app.'
    );
  });

  it('maps spend-limit rejections to the dashboard', async () => {
    fetchMock.mockResolvedValue(
      restResponse({ error: { code: 'daily_limit_exceeded', message: 'x' } }, 429)
    );
    await expect(aivPost('/search', { query: 'q' })).rejects.toThrow(
      'Cite42 spending limit reached. Change it in the Cite42 dashboard at https://www.cite42.dev/app.'
    );
  });

  it('surfaces other API errors with status, path, and body for debugging', async () => {
    fetchMock.mockResolvedValue(
      restResponse({ error: { code: 'invalid_request', message: 'query required' } }, 400)
    );
    await expect(aivPost('/search', {})).rejects.toThrow(/Cite42 API 400 \/search/);
  });
});
