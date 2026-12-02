// Returns the Pokémon TCG set list (newest first) from the Pokémon TCG API.
// Server-side so published (anonymous) visitors can pick a set even when the
// public API rate-limits or hiccups; the upstream API is retried on 5xx.
//
// Output: { sets: [...], count: 24 }

const MAX_ATTEMPTS = 6;

// The upstream API fails roughly half of all requests with transient 500/502s,
// so retry with a short backoff until it returns real JSON.
async function fetchSets() {
  const params = new URLSearchParams({ orderBy: '-releaseDate', pageSize: '100' });
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`https://api.pokemontcg.io/v2/sets?${params}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) return await res.json();
      console.error(`fetchPokemonSets attempt ${attempt} → HTTP ${res.status} (${contentType})`);
    } catch (e) {
      console.error(`fetchPokemonSets attempt ${attempt} failed`, e.message);
    }
    if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, Math.min(300 * Math.pow(2, attempt - 1), 1500)));
  }
  return null;
}

export default async function(req) {
  try {
    const json = await fetchSets();
    if (!json?.data?.length) {
      console.error('fetchPokemonSets: upstream returned no sets');
      return Response.json({ error: 'Could not load sets right now' }, { status: 502 });
    }
    return Response.json({ sets: json.data, count: json.data.length });
  } catch (error) {
    console.error('fetchPokemonSets error:', error);
    return Response.json({ error: error.message }, { status: 500 });
  }
}