// Starts (or reopens) the buyer↔seller conversation for a marketplace listing.
// Display names and listing details are read from the real User and
// MarketplaceListing records — never taken from the client — so a user cannot
// impersonate support staff or another trader in the inbox.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const { listing_id } = await req.json().catch(() => ({}));
    if (!listing_id || typeof listing_id !== 'string')
      return Response.json({ error: 'listing_id is required' }, { status: 400 });

    const listing = await base44.asServiceRole.entities.MarketplaceListing
      .get(listing_id)
      .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!listing) return Response.json({ error: 'Listing not found' }, { status: 404 });

    const sellerId = listing.created_by_id;
    if (!sellerId) return Response.json({ error: 'Listing has no seller' }, { status: 400 });
    if (sellerId === user.id) return Response.json({ error: 'You cannot message your own listing' }, { status: 400 });

    const existing = await base44.asServiceRole.entities.Conversation.filter({
      buyer_id: user.id,
      seller_id: sellerId,
      listing_id,
    });
    if (existing.length) return Response.json({ conversation_id: existing[0].id, existing: true });

    const seller = await base44.asServiceRole.entities.User.get(sellerId).catch(() => null);

    const conversation = await base44.asServiceRole.entities.Conversation.create({
      listing_id,
      listing_name: listing.name || '',
      listing_image: listing.image_small || listing.image_large || '',
      listing_price: listing.asking_price || 0,
      seller_id: sellerId,
      seller_name: seller?.display_name || seller?.full_name || 'Seller',
      buyer_id: user.id,
      buyer_name: user.full_name || user.email || 'Buyer',
      buyer_unread: 0,
      seller_unread: 0,
    });

    return Response.json({ conversation_id: conversation.id, existing: false });
  } catch (error) {
    console.error('startChatConversation error:', error);
    return Response.json({ error: error.message }, { status: 500 });
  }
}