// Shared marketplace fee rules used by backend functions (Deno runtime).
// The platform fee is a server-side constant: it must never be read from a
// client-writable record such as MarketplaceListing.platform_fee, or a seller
// could list with a zero/negative fee and drain the platform's Stripe balance.

export const PLATFORM_FEE_PERCENT = 3;

// Convert a currency amount to integer cents, rejecting junk values.
export function toCents(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

// Platform fee in cents for a card price in cents (always 0 or positive).
export function platformFeeCents(cardPriceCents) {
  const price = Number.isFinite(cardPriceCents) && cardPriceCents > 0 ? Math.round(cardPriceCents) : 0;
  return Math.round((price * PLATFORM_FEE_PERCENT) / 100);
}