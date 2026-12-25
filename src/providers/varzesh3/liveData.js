'use strict';

const { getConfig, requestJson, ProviderRequestError } = require('./httpClient');

const DEFAULT_LIVESCORE_CACHE_TTL_MS = 10000;

function normalizeProviderMatchId(value) {
  if (value === null || value === undefined) {
    return null;
  }
  const normalized = String(value).trim();
  return normalized || null;
}

function extractLeagues(root) {
  if (Array.isArray(root)) {
    return root;
  }
  if (!root || typeof root !== 'object') {
    return [];
  }

  for (const candidate of [root.leagues, root.items, root.data]) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  if (root.data && typeof root.data === 'object') {
    for (const candidate of [root.data.leagues, root.data.items]) {
      if (Array.isArray(candidate)) {
        return candidate;
      }
    }
  }

  return [];
}

function flattenTodayLivescore(root) {
  const matchesById = new Map();

  for (const league of extractLeagues(root)) {
    for (const date of Array.isArray(league?.dates) ? league.dates : []) {
      for (const match of Array.isArray(date?.matches) ? date.matches : []) {
        const id = normalizeProviderMatchId(match?.id);
        if (!id || matchesById.has(id)) {
          continue;
        }
        matchesById.set(id, {
          ...match,
          date: match.date ?? date?.date ?? null,
          provider_league_id: league.id,
          provider_sport: league.sport
        });
      }
    }
  }

  return [...matchesById.values()];
}

async function fetchTodayLivescore(options = {}) {
  return fetchLivescoreByOffset(0, options);
}

function offsetPath(offset) {
  if (!Number.isInteger(offset) || offset < -2 || offset > 2) {
    throw new RangeError('Unsupported livescore offset');
  }
  return offset === 0 ? 'today' : String(offset);
}

function extractJsonArray(text, start) {
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '[') depth += 1;
    else if (char === ']' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new ProviderRequestError('invalid_json');
}

function todayLeaguesFromHtml(html) {
  // The site's Next.js HTML embeds its selected, server-rendered day as JSON.
  // Decode only the script string containing that selected day.
  for (const match of html.matchAll(/self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g)) {
    let chunk;
    try { chunk = JSON.parse(match[1]); } catch { continue; }
    const day = /"title":"امروز","selected":true/.exec(chunk);
    if (!day) continue;
    const marker = '"dataFetched":true,"leagues":';
    const start = chunk.indexOf(marker, day.index);
    if (start < 0 || start - day.index > 500) continue;
    const arrayStart = start + marker.length;
    return extractJsonArray(chunk, arrayStart);
  }
  throw new ProviderRequestError('invalid_json');
}

function containsToday(records) {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' });
  const today = format.format(new Date());
  return records.some(match => {
    const kickoff = Date.parse(match.startOnUtc);
    return Number.isFinite(kickoff) && format.format(kickoff) === today;
  });
}

async function fetchTodayWebsite(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  try {
    const response = await fetchImpl('https://www.varzesh3.ir/livescore', {
      signal: AbortSignal.timeout(30000), headers: { accept: 'text/html' }
    });
    if (!response.ok) throw new ProviderRequestError('http', response.status);
    const html = await response.text();
    if (html.length > 2000000) throw new ProviderRequestError('invalid_json');
    const records = flattenTodayLivescore(todayLeaguesFromHtml(html));
    if (records.length && !containsToday(records)) throw new ProviderRequestError('stale');
    return records;
  } catch (error) {
    if (error instanceof ProviderRequestError) throw error;
    throw new ProviderRequestError('network');
  }
}

async function fetchLivescoreByOffset(offset, options = {}) {
  const path = offsetPath(offset);
  const request = options.requestJson || (url => requestJson(url, { retries: 0, timeoutMs: 35000 }));
  const { baseUrl } = getConfig();
  let root;
  try {
    // The website refreshes its API URL with an e cache key. Use a
    // minute-bounded key so intermediary caches cannot pin an old day.
    const cacheKey = Math.floor(Date.now() / 60000) * 60000;
    root = await request(`${baseUrl}/livescore/${path}?e${cacheKey}`);
  } catch (error) {
    if (offset === 0 && !options.requestJson) return fetchTodayWebsite();
    throw error;
  }
  if (!Array.isArray(root) && ![root?.leagues, root?.items, root?.data,
    root?.data?.leagues, root?.data?.items].some(Array.isArray)) {
    throw new ProviderRequestError('invalid_json');
  }
  const records = flattenTodayLivescore(root);
  // A successful HTTP response can still be an old CDN snapshot. Confirm the
  // requested Tehran day before treating it as today's live scoreboard.
  if (offset === 0 && !options.requestJson && records.length) {
    if (!containsToday(records)) return fetchTodayWebsite();
  }
  return records;
}

function configuredCacheTtl() {
  const value = Number.parseInt(
    process.env.VARZESH3_LIVESCORE_CACHE_TTL_MS,
    10
  );
  return Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_LIVESCORE_CACHE_TTL_MS;
}

function createLivescoreCache(options = {}) {
  const fetchMatches = options.fetchMatches || fetchTodayLivescore;
  const now = options.now || Date.now;
  const ttlMs = options.ttlMs ?? configuredCacheTtl();
  let cached = null;
  let expiresAt = 0;
  let inFlight = null;
  let generation = 0;

  async function get() {
    if (cached !== null && now() < expiresAt) {
      return structuredClone(cached);
    }
    if (inFlight) {
      return structuredClone(await inFlight);
    }

    const refreshGeneration = generation;
    const refresh = (async () => {
      const matches = await fetchMatches();
      const snapshot = structuredClone(matches);
      if (refreshGeneration === generation) {
        cached = snapshot;
        expiresAt = now() + ttlMs;
      }
      return snapshot;
    })();
    inFlight = refresh;

    try {
      return structuredClone(await refresh);
    } finally {
      if (inFlight === refresh) {
        inFlight = null;
      }
    }
  }

  // Refresh independently of the HTTP request. Expired snapshots must never
  // be returned as live data, including to notification consumers.
  async function getFast() {
    if (cached !== null && now() < expiresAt) return structuredClone(cached);
    // Join the shared refresh within the caller's budget. A timeout only
    // releases this caller; the refresh can still populate the next poll.
    let timer;
    try {
      return await Promise.race([
        get(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new ProviderRequestError('warming')), options.waitMs ?? 5500);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function clear() {
    cached = null;
    expiresAt = 0;
    inFlight = null;
    generation += 1;
  }

  function peek() {
    return cached === null ? null : structuredClone(cached);
  }

  return { clear, get, getFast, peek };
}

function createOffsetLivescoreCache(options = {}) {
  const now = options.now || Date.now;
  const fetchMatches = options.fetchMatches || fetchLivescoreByOffset;
  const caches = new Map();
  const dayFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  let day = null;
  function clear() {
    for (const cache of caches.values()) cache.clear();
    caches.clear();
  }
  function get(offset = 0) {
    offsetPath(offset);
    const currentDay = dayFormat.format(new Date(now()));
    if (currentDay !== day) {
      clear();
      day = currentDay;
    }
    if (!caches.has(offset)) {
      caches.set(offset, createLivescoreCache({
        ...options, now, fetchMatches: () => fetchMatches(offset)
      }));
    }
    return caches.get(offset).get();
  }
  function getFast(offset = 0) {
    // Initialize the offset and invalidate at Tehran midnight without waiting.
    offsetPath(offset);
    const currentDay = dayFormat.format(new Date(now()));
    if (currentDay !== day) {
      clear();
      day = currentDay;
    }
    if (!caches.has(offset)) {
      caches.set(offset, createLivescoreCache({
        ...options, now, fetchMatches: () => fetchMatches(offset)
      }));
    }
    return caches.get(offset).getFast();
  }
  return { get, getFast, clear };
}

const defaultCache = createOffsetLivescoreCache();

module.exports = {
  DEFAULT_LIVESCORE_CACHE_TTL_MS,
  clearLivescoreCache: defaultCache.clear,
  createLivescoreCache,
  createOffsetLivescoreCache,
  fetchLivescoreByOffset,
  getLivescoreByOffset: defaultCache.get,
  getFreshLivescoreByOffset: defaultCache.getFast,
  fetchTodayLivescore,
  todayLeaguesFromHtml,
  flattenTodayLivescore,
  getTodayLivescore: () => defaultCache.get(0),
  normalizeProviderMatchId
};
