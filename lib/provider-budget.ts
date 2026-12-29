import "server-only";

import connectMongoDB from "@/lib/mongodb";
import ProviderUsage from "@/models/ProviderUsage";

/**
 * A daily ceiling on calls to each outside provider.
 *
 * Rate limits slow one caller down; they do not stop a shared demo from
 * spending a whole free-tier allowance over a day. This counts every upstream
 * call and refuses the next one once the day's allowance is gone, so the worst
 * case is a feature that says it has hit its limit, not a blocked key or a
 * bill.
 *
 * The count lives in the database rather than in memory because the host
 * restarts the process on every deploy and after idle periods, and each
 * restart would otherwise hand out a fresh allowance.
 *
 * The defaults sit under what each provider's free plan allowed when this was
 * written. Check them against the plans actually in use, and override any of
 * them with DEMO_BUDGET_<PROVIDER>, for example DEMO_BUDGET_NOMINATIM=500.
 */
export const PROVIDER_DAILY_BUDGETS = {
  nominatim: 2000,
  openrouteservice: 1500,
  // Place suggestions, at two calls a search. The plan allows 3000 a day.
  heigit_geocoding: 2800,
  tomtom_routing: 2000,
  tomtom_tiles: 20000,
  openweather: 800,
  // Weather notes on reminders. Each call also counts towards openweather,
  // so this is the most of that allowance they can use.
  weather_notes: 100,
  pathao: 1000,
  // Model calls for the trip assistant, which are paid per token. 400 calls
  // is about 240 assistant messages; at the rate measured with glm-5.3-flash
  // (about $0.00017 a call) that is under $0.10 a day. See
  // docs/AI_ASSISTANT_PLAN.md.
  ollama: 400,
  // Voice clips run for at most 30 seconds each.
  groq: 200,
  groq_chat: 100,
} as const;

export type Provider = keyof typeof PROVIDER_DAILY_BUDGETS;

export class ProviderBudgetError extends Error {
  provider: Provider;

  constructor(provider: Provider, budget: number) {
    super(`Daily demo budget of ${budget} calls reached for ${provider}.`);
    this.name = "ProviderBudgetError";
    this.provider = provider;
  }
}

export function getDailyBudget(provider: Provider) {
  const override = Number(process.env[`DEMO_BUDGET_${provider.toUpperCase()}`]);

  return Number.isInteger(override) && override >= 0
    ? override
    : PROVIDER_DAILY_BUDGETS[provider];
}

function isDuplicateKeyError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === 11000
  );
}

async function addUsage(provider: Provider, day: string, calls: number) {
  const record = (await ProviderUsage.findOneAndUpdate(
    { provider, day },
    { $inc: { count: calls } },
    { upsert: true, returnDocument: "after" },
  ).lean()) as { count?: number } | null;

  return record?.count ?? calls;
}

/**
 * Records `calls` upstream calls about to be made, and throws
 * ProviderBudgetError instead if they would exceed today's allowance.
 *
 * Call it immediately before the request, not for cache hits.
 *
 * `required` is for optional extras: if the call can't be counted, this
 * throws, so it isn't made.
 */
export async function spendProviderBudget(
  provider: Provider,
  calls = 1,
  { required = false }: { required?: boolean } = {},
) {
  const budget = getDailyBudget(provider);
  const day = new Date().toISOString().slice(0, 10);
  let used: number;

  try {
    await connectMongoDB();

    try {
      used = await addUsage(provider, day, calls);
    } catch (error) {
      // Two first calls of the day can both try to create the counter.
      if (!isDuplicateKeyError(error)) throw error;
      used = await addUsage(provider, day, calls);
    }
  } catch (error) {
    if (required) throw error;

    // The budget is a guard, not a dependency: if the counter cannot be read
    // the call goes ahead, as it would have before the guard existed.
    console.warn(`Provider budget check failed for ${provider}:`, error);
    return;
  }

  if (used > budget) {
    throw new ProviderBudgetError(provider, budget);
  }
}

/** How long a batched count may wait to be saved. */
const BATCH_MS = 5_000;

/**
 * spendProviderBudget for calls that come dozens at a time, such as map tiles.
 *
 * It keeps count in memory and saves the total every few seconds, so a call
 * doesn't wait for the database. The ceiling is the same. A server that stops
 * loses at most the last few seconds of counting.
 */
export function createBatchedBudget(provider: Provider) {
  // `saved` is the day's total as last read, and null until then.
  let count = { day: "", saved: null as number | null, saving: 0, pending: 0 };
  let reading: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function save(target: typeof count) {
    const calls = target.pending;
    target.pending = 0;
    target.saving += calls;
    try {
      await connectMongoDB();
      target.saved = await addUsage(provider, target.day, calls);
    } catch (error) {
      // Counted with the next batch.
      target.pending += calls;
      console.warn(`Provider budget check failed for ${provider}:`, error);
    } finally {
      target.saving -= calls;
    }
  }

  function saveSoon() {
    timer ??= setTimeout(async () => {
      const target = count;
      await save(target);
      timer = null;
      if (target.pending > 0) saveSoon();
    }, BATCH_MS);
    timer.unref?.();
  }

  return async function spend() {
    const day = new Date().toISOString().slice(0, 10);
    if (count.day !== day) {
      if (count.pending > 0) void save(count);
      count = { day, saved: null, saving: 0, pending: 0 };
      reading = null;
    }

    const today = count;
    if (today.saved === null) {
      reading ??= save(today).finally(() => { reading = null; });
      await reading;
    }

    // A total that can't be read doesn't stop the call, as above.
    const used = (today.saved ?? 0) + today.saving + today.pending;
    const budget = getDailyBudget(provider);
    if (used >= budget) throw new ProviderBudgetError(provider, budget);

    today.pending += 1;
    saveSoon();
  };
}

/** What a user is told when a feature's provider allowance is spent. */
export function budgetReachedMessage(feature: string) {
  return `The demo has reached today's limit for ${feature}. It resets at midnight UTC.`;
}
