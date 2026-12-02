// Sends a chat message inside a marketplace conversation.
// The sender identity (id + display name) and the recipient are derived from
// the authenticated user and the stored conversation — never from the client —
// so message metadata cannot be forged.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';

const MAX_TEXT_LENGTH = 4000;

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const conversationId = body?.conversation_id;
    const text = typeof body?.text === 'string' ? body.text.trim().slice(0, MAX_TEXT_LENGTH) : '';
    const imageUrl = typeof body?.image_url === 'string' && body.image_url ? body.image_url : null;

    if (!conversationId || typeof conversationId !== 'string')
      return Response.json({ error: 'conversation_id is required' }, { status: 400 });
    if (!text && !imageUrl)
      return Response.json({ error: 'text or image_url is required' }, { status: 400 });

    const conversation = await base44.asServiceRole.entities.Conversation
      .get(conversationId)
      .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!conversation) return Response.json({ error: 'Conversation not found' }, { status: 404 });

    const isBuyer = conversation.buyer_id === user.id;
    const isSeller = conversation.seller_id === user.id;
    if (!isBuyer && !isSeller) return Response.json({ error: 'Not part of this conversation' }, { status: 403 });

    const recipientId = isBuyer ? conversation.seller_id : conversation.buyer_id;

    const message = await base44.asServiceRole.entities.Message.create({
      conversation_id: conversation.id,
      sender_id: user.id,
      sender_name: user.full_name || user.email || 'Member',
      recipient_id: recipientId,
      text,
      image_url: imageUrl,
      listing_id: conversation.listing_id,
      read: false,
    });

    const unreadField = isBuyer ? 'seller_unread' : 'buyer_unread';
    await base44.asServiceRole.entities.Conversation.update(conversation.id, {
      last_message: imageUrl && !text ? '📷 Photo' : text,
      last_message_date: new Date().toISOString(),
      last_sender_id: user.id,
      [unreadField]: (conversation[unreadField] || 0) + 1,
    });

    return Response.json({ message_id: message.id });
  } catch (error) {
    console.error('sendChatMessage error:', error);
    return Response.json({ error: error.message }, { status: 500 });
  }
}