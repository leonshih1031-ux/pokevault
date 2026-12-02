// Creates a Stripe Checkout session for buying one or more marketplace listings (cart).
// Creates a pending Order + OrderItems, then redirects to Stripe Checkout.
// After payment, the webhook marks the order as paid, transfers funds to each
// seller's connected Stripe account, and marks listings as sold.
//
// Every listing is atomically held for the order before payment, so two buyers
// can never both check out (and pay for) the same card.
//
// Input:  { listing_ids: string[], shipping: { name, email, country, address, city, state, postal_code, phone }, shipping_company: string, notes?: string }
// Output: { url: string, session_id: string, order_id: string }

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { PLATFORM_FEE_PERCENT, toCents, platformFeeCents } from '../../shared/marketplaceFees.ts';

// How long a card is held for one buyer while they pay. An abandoned checkout
// frees itself after this instead of locking the card forever.
const RESERVATION_MS = 30 * 60 * 1000;

// Take the hold on a listing. The conditional update is a single database
// operation, so of two buyers racing for the same card only one matches an
// unreserved listing; the other's update changes nothing. Re-reading confirms
// which order actually owns the hold.
async function reserveListing(base44, listingId, orderId) {
  const nowIso = new Date().toISOString();
  const untilIso = new Date(Date.now() + RESERVATION_MS).toISOString();

  await base44.asServiceRole.entities.MarketplaceListing.updateMany(
    {
      id: listingId,
      status: 'active',
      $or: [
        { reserved_by_order: orderId },
        { reserved_until: null },
        { reserved_until: { $exists: false } },
        { reserved_until: { $lt: nowIso } },
      ],
    },
    { $set: { reserved_by_order: orderId, reserved_until: untilIso } }
  );

  const fresh = await base44.asServiceRole.entities.MarketplaceListing.get(listingId).catch(() => null);
  if (fresh?.status === 'active' && fresh?.reserved_by_order === orderId) return fresh;
  return null;
}

async function releaseListings(base44, listingIds, orderId) {
  for (const id of listingIds) {
    try {
      await base44.asServiceRole.entities.MarketplaceListing.updateMany(
        { id, status: 'active', reserved_by_order: orderId },
        { $set: { reserved_by_order: null, reserved_until: null } }
      );
    } catch (e) {
      console.error('releaseListing failed for', id, e?.message);
    }
  }
}

export default async function(req) {
  const base44 = createClientFromRequest(req);
  const reservedIds = [];
  let orderId = null;

  try {
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    // De-duplicate: the same listing submitted twice must never be charged twice.
    const listingIds = Array.isArray(body?.listing_ids) ? [...new Set(body.listing_ids)] : [];
    const shipping = body?.shipping;
    const shippingCompany = body?.shipping_company;

    if (listingIds.length === 0)
      return Response.json({ error: 'listing_ids is required' }, { status: 400 });
    if (!shipping?.country || !shipping?.address)
      return Response.json({ error: 'Shipping address is required' }, { status: 400 });
    if (!shippingCompany)
      return Response.json({ error: 'Shipping company is required' }, { status: 400 });

    // Fetch and validate all listings
    const candidates = [];
    for (const id of listingIds) {
      const l = await base44.asServiceRole.entities.MarketplaceListing.get(id).catch(() => null);
      if (!l || l.status !== 'active') continue;
      if (l.created_by_id === user.id) continue;
      candidates.push(l);
    }
    if (candidates.length === 0)
      return Response.json({ error: 'No valid listings to purchase' }, { status: 400 });

    // Verify all sellers have Stripe connected
    const sellerIds = [...new Set(candidates.map((l) => l.created_by_id))];
    for (const sid of sellerIds) {
      const s = await base44.asServiceRole.entities.User.get(sid);
      if (!s?.seller_stripe_account_id)
        return Response.json({ error: 'One or more sellers have not connected Stripe for payouts' }, { status: 400 });
    }

    // Create the pending order first — its id is the reservation token.
    const order = await base44.asServiceRole.entities.Order.create({
      buyer_name: shipping.name || '',
      buyer_email: shipping.email || '',
      shipping_country: shipping.country,
      shipping_address: shipping.address,
      shipping_city: shipping.city || '',
      shipping_state: shipping.state || '',
      shipping_postal_code: shipping.postal_code || '',
      shipping_phone: shipping.phone || '',
      shipping_company: shippingCompany,
      total_amount: 0,
      platform_fee_total: 0,
      shipping_cost: 0,
      items_count: 0,
      status: 'pending_payment',
      notes: body?.notes || '',
    });
    orderId = order.id;

    // Hold each listing for this order. Cards another buyer already holds are
    // dropped here instead of being sold twice.
    const listings = [];
    for (const c of candidates) {
      const held = await reserveListing(base44, c.id, order.id);
      if (held) {
        listings.push(held);
        reservedIds.push(held.id);
      }
    }
    if (listings.length === 0) {
      await base44.asServiceRole.entities.Order.update(order.id, { status: 'cancelled' });
      return Response.json({ error: 'Those cards are no longer available' }, { status: 409 });
    }

    // Calculate combined shipping — all cards ship in one package.
    const expressCarriers = ['DHL Express', 'FedEx', 'UPS', 'EMS'];
    const isExpress = expressCarriers.includes(shippingCompany);
    const shippingBase = isExpress ? 6.99 : 3.99;
    const shippingPerExtra = isExpress ? 0.75 : 0.50;
    const shippingCost = shippingBase + (listings.length - 1) * shippingPerExtra;
    const shippingCents = Math.round(shippingCost * 100);

    // Calculate totals (all in cents). The fee is the server-side platform
    // constant — a listing's own platform_fee field is client-writable and is
    // never used for money math.
    let totalAmount = 0;
    let platformFeeTotal = 0;
    const priced = listings.map((l) => {
      const cardPrice = toCents(l.asking_price);
      const platformFee = platformFeeCents(cardPrice);
      totalAmount += cardPrice + platformFee;
      platformFeeTotal += platformFee;
      return { listing: l, cardPrice, platformFee, itemTotal: cardPrice + platformFee };
    });

    const orderItems = priced.map(({ listing: l }) => ({
      listing_id: l.id,
      seller_id: l.created_by_id,
      card_name: l.name,
      card_image: l.image_small || l.image_large,
      set_name: l.set_name,
      number: l.number,
      asking_price: l.asking_price,
      platform_fee: PLATFORM_FEE_PERCENT,
      condition: l.condition,
      variant: l.variant,
      status: 'preparing',
    }));
    totalAmount += shippingCents;

    await base44.asServiceRole.entities.Order.update(order.id, {
      total_amount: totalAmount / 100,
      platform_fee_total: platformFeeTotal / 100,
      shipping_cost: shippingCost,
      items_count: orderItems.length,
    });

    // Create OrderItems (bulk — one call instead of N)
    await base44.asServiceRole.entities.OrderItem.bulkCreate(
      orderItems.map((item) => ({ ...item, order_id: order.id }))
    );

    // Create Stripe Checkout session (platform collects, transfers done in webhook)
    const secretKey = Deno.env.get('STRIPE_SECRET_KEY');
    const appId = Deno.env.get('BASE44_APP_ID');
    const origin = req.headers.get('X-Base44-App-Url');
    if (!origin) {
      await base44.asServiceRole.entities.Order.update(order.id, { status: 'cancelled' });
      await releaseListings(base44, reservedIds, order.id);
      return Response.json({ error: 'Missing app URL header — cannot create checkout' }, { status: 500 });
    }

    const params = new URLSearchParams();
    params.append('mode', 'payment');
    params.append('payment_method_types[0]', 'card');
    params.append('payment_intent_data[transfer_group]', order.id);

    priced.forEach(({ listing: l, itemTotal }, i) => {
      params.append(`line_items[${i}][quantity]`, '1');
      params.append(`line_items[${i}][price_data][currency]`, 'usd');
      params.append(`line_items[${i}][price_data][unit_amount]`, String(itemTotal));
      params.append(`line_items[${i}][price_data][product_data][name]`, l.name);
      const desc = `${l.set_name || ''} · #${l.number || ''} · ${l.condition || ''}`.replace(/^ · | · $/g, '').trim();
      if (desc) params.append(`line_items[${i}][price_data][product_data][description]`, desc);
      if (l.image_small) params.append(`line_items[${i}][price_data][product_data][images][0]`, l.image_small);
    });

    // Shipping line item (combined — one package for all cards)
    const shipIdx = listings.length;
    params.append(`line_items[${shipIdx}][quantity]`, '1');
    params.append(`line_items[${shipIdx}][price_data][currency]`, 'usd');
    params.append(`line_items[${shipIdx}][price_data][unit_amount]`, String(shippingCents));
    params.append(`line_items[${shipIdx}][price_data][product_data][name]`, `Shipping (${shippingCompany})`);

    params.append('metadata[base44_app_id]', appId || '');
    params.append('metadata[order_id]', order.id);
    params.append('success_url', `${origin}/orders?purchase=success&order=${order.id}`);
    params.append('cancel_url', `${origin}/orders?purchase=cancelled&order=${order.id}`);

    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Stripe-Version': '2025-10-29.clover',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: params,
    });

    if (!res.ok) {
      const err = await res.json();
      console.error('Stripe checkout create error:', err);
      await base44.asServiceRole.entities.Order.update(order.id, { status: 'cancelled' });
      await releaseListings(base44, reservedIds, order.id);
      return Response.json({ error: err.error?.message || 'Failed to create checkout session' }, { status: 400 });
    }

    const session = await res.json();
    await base44.asServiceRole.entities.Order.update(order.id, { stripe_session_id: session.id });

    return Response.json({ url: session.url, session_id: session.id, order_id: order.id });
  } catch (error) {
    console.error('createMarketplaceCheckout error:', error);
    // Never leave a card held by a checkout that failed to start.
    if (orderId && reservedIds.length > 0) {
      try {
        await base44.asServiceRole.entities.Order.update(orderId, { status: 'cancelled' });
      } catch (e) {
        console.error('cancel order failed', orderId, e?.message);
      }
      await releaseListings(base44, reservedIds, orderId);
    }
    return Response.json({ error: error.message }, { status: 500 });
  }
}