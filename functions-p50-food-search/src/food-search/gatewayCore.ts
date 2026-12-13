import {
  FOOD_TEXT_SEARCH_CONTRACT_VERSION,
  FOOD_TEXT_SEARCH_PROVIDER_CONTRACT_VERSION,
  parseFoodSearchRequest,
  parseSearchALiciousResponse,
  providerSearchBody,
  type FoodSearchResponse,
  type FoodSearchSummary,
} from './contracts.js';

export const FOOD_SEARCH_PROVIDER_URL = 'https://search.openfoodfacts.org/search';
export const FOOD_SEARCH_PROVIDER_INTERVAL_MS = 8_000;
export const FOOD_SEARCH_PROVIDER_TIMEOUT_MS = 8_000;
export const FOOD_SEARCH_CACHE_TTL_MS = 60_000;
export const FOOD_SEARCH_CACHE_MAXIMUM = 50;
export const FOOD_SEARCH_RATE_LIMIT_PATH = 'systemFoodSearchGateway/rateLimit';

export type FoodSearchGatewayCode =
  'unauthenticated' | 'invalid-request' | 'rate-limited' | 'provider-unavailable';

export class FoodSearchGatewayError extends Error {
  constructor(
    public readonly code: FoodSearchGatewayCode,
    public readonly retryAfterSeconds?: number,
  ) {
    super(code);
  }
}

type CacheEntry = { expiresAt: number; results: FoodSearchSummary[] };

export class FoodSearchMemoryCache {
  private readonly entries = new Map<string, CacheEntry>();

  get(key: string, now: number) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.results.map((result) => ({ ...result }));
  }

  put(key: string, results: FoodSearchSummary[], now: number) {
    this.entries.delete(key);
    this.entries.set(key, {
      expiresAt: now + FOOD_SEARCH_CACHE_TTL_MS,
      results: results.map((result) => ({ ...result })),
    });
    while (this.entries.size > FOOD_SEARCH_CACHE_MAXIMUM) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  get size() {
    return this.entries.size;
  }
}

type SafeLogger = {
  info(event: string, fields: Record<string, unknown>): void;
  warn(event: string, fields: Record<string, unknown>): void;
};

export type FoodSearchProviderFailure =
  | { stage: 'http'; status: number }
  | {
      stage:
        | 'transport'
        | 'timeout'
        | 'redirect'
        | 'body-read'
        | 'response-size'
        | 'utf8'
        | 'json'
        | 'schema';
    };

type GatewayDependencies = {
  fetcher: typeof fetch;
  rateGate: { reserve(now: number): Promise<void> };
  cache: FoodSearchMemoryCache;
  userAgent: string;
  signal?: AbortSignal;
  now?: () => number;
  logger?: SafeLogger;
  onProviderFailure?: (failure: FoodSearchProviderFailure) => void;
};

function cacheKey(query: string, languageCodes: readonly string[]) {
  return JSON.stringify([query, ...languageCodes]);
}

function validUserAgent(value: string) {
  const normalized = value.trim();
  return normalized.length >= 8 && normalized.length <= 256 && !/[\r\n\0]/.test(normalized);
}

async function readWithSignal<T>(work: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        abort = () => reject(new FoodSearchGatewayError('provider-unavailable'));
        signal.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function fetchProvider(
  fetcher: typeof fetch,
  request: ReturnType<typeof parseFoodSearchRequest>,
  userAgent: string,
  signal?: AbortSignal,
  onFailure?: GatewayDependencies['onProviderFailure'],
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FOOD_SEARCH_PROVIDER_TIMEOUT_MS);
  const transferSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let failure: FoodSearchProviderFailure = { stage: 'transport' };
  try {
    const response = await readWithSignal(
      fetcher(FOOD_SEARCH_PROVIDER_URL, {
        method: 'POST',
        signal: transferSignal,
        redirect: onFailure ? 'manual' : 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': userAgent.trim(),
        },
        body: JSON.stringify(providerSearchBody(request)),
      }),
      transferSignal,
    );
    if (!response.ok) {
      failure =
        response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)
          ? { stage: 'redirect' }
          : { stage: 'http', status: response.status };
      void response.body?.cancel().catch(() => {});
      if (response.status === 429) throw new FoodSearchGatewayError('rate-limited', 8);
      if (response.status === 400 || response.status === 422)
        throw new FoodSearchGatewayError('invalid-request');
      throw new FoodSearchGatewayError('provider-unavailable');
    }
    failure = { stage: 'body-read' };
    const reader = response.body?.getReader();
    if (!reader) throw new FoodSearchGatewayError('provider-unavailable');
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await readWithSignal(reader.read(), transferSignal);
        if (done) break;
        length += value.byteLength;
        if (length > 262144) {
          failure = { stage: 'response-size' };
          throw new FoodSearchGatewayError('provider-unavailable');
        }
        chunks.push(value);
      }
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    failure = { stage: 'utf8' };
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    failure = { stage: 'json' };
    const json: unknown = JSON.parse(decoded);
    failure = { stage: 'schema' };
    return parseSearchALiciousResponse(json);
  } catch (error) {
    if (!signal?.aborted) {
      try {
        onFailure?.(controller.signal.aborted ? { stage: 'timeout' } : failure);
      } catch {
        // Observability cannot change the client error or retry behavior.
      }
    }
    if (error instanceof FoodSearchGatewayError) throw error;
    throw new FoodSearchGatewayError('provider-unavailable');
  } finally {
    clearTimeout(timeout);
  }
}

export function createFoodSearchGateway(dependencies: GatewayDependencies) {
  const now = dependencies.now ?? Date.now;
  const logger = dependencies.logger ?? console;
  return async (uid: string | null, payload: unknown): Promise<FoodSearchResponse> => {
    const started = now();
    let cacheHit = false;
    let providerStatusClass = 'not-called';
    try {
      if (!uid) throw new FoodSearchGatewayError('unauthenticated');
      let request: ReturnType<typeof parseFoodSearchRequest>;
      try {
        request = parseFoodSearchRequest(payload);
      } catch {
        throw new FoodSearchGatewayError('invalid-request');
      }
      if (!validUserAgent(dependencies.userAgent))
        throw new FoodSearchGatewayError('provider-unavailable');
      const key = cacheKey(request.query, request.languageCodes);
      let results = dependencies.cache.get(key, now());
      if (results) cacheHit = true;
      else {
        await dependencies.rateGate.reserve(now());
        providerStatusClass = 'attempted';
        results = await fetchProvider(
          dependencies.fetcher,
          request,
          dependencies.userAgent,
          dependencies.signal,
          dependencies.onProviderFailure,
        );
        providerStatusClass = 'success';
        dependencies.cache.put(key, results, now());
      }
      logger.info('food_search_gateway_complete', {
        outcome: 'success',
        cacheHit,
        resultCount: results.length,
        providerStatusClass,
        durationMs: Math.max(0, now() - started),
      });
      return {
        contractVersion: FOOD_TEXT_SEARCH_CONTRACT_VERSION,
        transportContractVersion: FOOD_TEXT_SEARCH_PROVIDER_CONTRACT_VERSION,
        results,
      };
    } catch (error) {
      const gatewayError =
        error instanceof FoodSearchGatewayError
          ? error
          : new FoodSearchGatewayError('provider-unavailable');
      logger.warn('food_search_gateway_failed', {
        outcome: gatewayError.code,
        cacheHit,
        providerStatusClass,
        durationMs: Math.max(0, now() - started),
      });
      throw gatewayError;
    }
  };
}

export function emulatorFoodSearchFetch(): typeof fetch {
  return async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { q?: string };
    const scenario = body.q;
    if (scenario === 'emulator429') return new Response('{}', { status: 429 });
    if (scenario === 'emulator503') return new Response('{}', { status: 503 });
    if (scenario === 'emulator400') return new Response('{}', { status: 400 });
    if (scenario === 'emulatorMalformed') return Response.json({ hits: { invalid: true } });
    if (scenario === 'emulatorEmpty') return Response.json({ hits: [] });
    return Response.json({
      hits: [{ code: '12345678', product_name: 'Emulator food result', brands: 'Synthetic brand' }],
      page: 1,
      page_size: 10,
      page_count: 1,
      count: 1,
      timed_out: false,
      took: 1,
      is_count_exact: true,
    });
  };
}
