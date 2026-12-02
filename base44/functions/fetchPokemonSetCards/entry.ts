// Fetches all cards for a Pokémon TCG set via the Pokémon TCG API.
// Runs server-side so published (anonymous) visitors get a reliable shared
// fetch instead of a per-browser call to a flaky public API. The upstream API
// returns intermittent 5xx / HTML error pages, so every page is retried.
//
// Input:  { set_id: "sv3pt5" }
// Output: { cards: [...], set_id: "sv3pt5", count: 123 }

const SET_EXTRAS = { swsh12pt5: ["swsh12pt5gg"] };
const MAX_PAGES = 6;

const MAX_ATTEMPTS = 6;

// The upstream API fails roughly half of all requests with transient 500/502s,
// so each page is retried with a short backoff until it returns real JSON.
async function fetchPage(setId, page) {
  const params = new URLSearchParams({ q: `set.id:${setId}`, page: String(page), pageSize: '250' });
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`https://api.pokemontcg.io/v2/cards?${params}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) return await res.json();
      if (res.status === 400 || res.status === 404) return null;
      console.error(`fetchPokemonSetCards: ${setId} page ${page} attempt ${attempt} → HTTP ${res.status} (${contentType})`);
    } catch (e) {
      console.error(`fetchPokemonSetCards: ${setId} page ${page} attempt ${attempt} failed`, e.message);
    }
    if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, Math.min(300 * Math.pow(2, attempt - 1), 1500)));
  }
  return null;
}

export default async function(req) {
  try {
    const body = await req.json().catch(() => ({}));
    const setId = body?.set_id;
    if (!setId || typeof setId !== 'string' || !/^[a-z0-9]{2,20}$/i.test(setId))
      return Response.json({ error: 'A valid set_id is required' }, { status: 400 });

    const ids = [setId, ...(SET_EXTRAS[setId] || [])];
    let all = [];
    for (const id of ids) {
      for (let p = 1; p <= MAX_PAGES; p++) {
        const json = await fetchPage(id, p);
        if (!json?.data?.length) break;
        all = all.concat(json.data);
        const total = json.totalCount || 0;
        if (p * 250 >= total) break;
      }
    }

    console.log(`fetchPokemonSetCards: ${setId} → ${all.length} cards`);
    return Response.json({ cards: all, set_id: setId, count: all.length });
  } catch (error) {
    console.error('fetchPokemonSetCards error:', error);
    return Response.json({ error: error.message }, { status: 500 });
  }
}