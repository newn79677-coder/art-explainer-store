const crypto = require('crypto');

module.exports = function registerStore(app, { supabase, razorpay, plans, telegram }) {
  const table = () => supabase.from('store_checkouts');
  const random = () => crypto.randomBytes(24).toString('base64url');
  const read = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
  };
  const one = (column, value) => read(table().select('*').eq(column, value).maybeSingle());
  const matches = (a, b) => typeof a === 'string' && typeof b === 'string' &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const channel = process.env.CHANNEL_ID;
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const telegramSecret = process.env.TELEGRAM_WEBHOOK_SECRET || (process.env.BOT_TOKEN &&
    crypto.createHmac('sha256', process.env.BOT_TOKEN).update('art-store-telegram-webhook-v1').digest('hex'));
  let username = process.env.STORE_BOT_USERNAME?.trim().replace(/^@/, '');
  async function botName() {
    if (!username) username = (await telegram('getMe', {})).username;
    if (!/^[a-zA-Z0-9_]+$/.test(username || '')) throw new Error('Invalid bot username');
    return username;
  }
  async function createOwnerPass(days) {
    const code = random();
    const url = 'https://t.me/' + await botName() + '?start=gift_' + code;
    await read(supabase.from('telegram_subscriptions').insert({
      invite_link: url, plan_days: days, status: 'pending', owner_claim_code: code,
      owner_claim_until: new Date(Date.now() + 3600000).toISOString()
    }));
    return url;
  }
  async function activateGift(row, buyer, time) {
    await read(supabase.from('telegram_subscriptions').update({
      status: 'active', expires_at: new Date(time + row.plan_days * 86400000).toISOString()
    }).eq('id', row.id).eq('telegram_user_id', buyer).eq('status', 'pending'));
  }
  async function claimGift(code, buyer) {
    const gifts = () => supabase.from('telegram_subscriptions');
    await read(gifts().update({ telegram_user_id: buyer }).eq('owner_claim_code', code)
      .eq('status', 'pending').is('telegram_user_id', null).gt('owner_claim_until', new Date().toISOString()));
    const row = await read(gifts().select('*').eq('owner_claim_code', code).maybeSingle());
    if (!row || String(row.telegram_user_id) !== String(buyer))
      return reply(buyer, 'This pass link has expired or has already been claimed. Contact the store owner.');
    if (row.status === 'pending') {
      if (!(await isMember(buyer))) return reply(buyer, 'Your ' + row.plan_days +
        '-day pass is ready. Request to join using this Telegram account.', await legacyInvite(row));
      await activateGift(row, buyer, Date.now());
    }
    return access(buyer, false);
  }
  const api = (route, handler) => app.post(route, async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      console.error(route, error.code || error.response?.status || 'operation failed');
      const reason = ['PGRST205', '42P01'].includes(error.code)
        ? 'Checkout database setup is incomplete. The store owner must run store.sql in Supabase.'
        : error.code === '42501' ? 'Checkout database access is unavailable. The store owner must check the server database key and permissions.'
        : 'The store could not complete this request. If you already paid, check payment status.';
      res.status(503).json({ error: reason });
    }
  });

  async function activate(buyer) {
    await read(supabase.rpc('activate_store_orders', { buyer }));
  }

  async function isMember(buyer) {
    const member = await telegram('getChatMember', { chat_id: channel, user_id: buyer });
    return ['member', 'administrator', 'creator'].includes(member.status) || member.is_member === true;
  }

  async function invite(row) {
    if (row.invite && Date.parse(row.invite_until) > Date.now() + 60000) return row.invite;
    const expires = Math.floor(Date.now() / 1000) + 3600;
    const created = await telegram('createChatInviteLink', {
      chat_id: channel, creates_join_request: true, expire_date: expires
    });
    let change = table().update({
      invite: created.invite_link, invite_until: new Date(expires * 1000).toISOString()
    }).eq('token', row.token);
    change = row.invite ? change.eq('invite', row.invite) : change.is('invite', null);
    return (await read(change.select().maybeSingle()) || await one('token', row.token)).invite;
  }

  async function reply(buyer, message, url) {
    await telegram('sendMessage', {
      chat_id: buyer, text: message,
      reply_markup: url
        ? { inline_keyboard: [[{ text: 'Request to Join', url }]] }
        : { keyboard: [[{ text: 'My Access' }, { text: 'Check Balance' }]], resize_keyboard: true }
    });
  }

  async function access(buyer, reconcile, welcome = '') {
    const purchases = await read(table().select('*').eq('telegram_id', buyer)
      .order('created_at', { ascending: false }));
    if (reconcile) {
      for (const row of purchases.filter(row => row.order_id && !row.payment_id).slice(0, 10)) {
        const payments = await razorpay.orders.fetchPayments(row.order_id);
        const captured = payments.items?.find(payment => payment.status === 'captured');
        if (captured && await recordPayment(captured)) row.payment_id = captured.id;
      }
    }
    const pending = purchases.find(row => row.payment_id && !row.expires_at);
    const member = await isMember(buyer);
    const gift = await read(supabase.from('telegram_subscriptions').select('*')
      .eq('telegram_user_id', buyer).eq('status', 'pending').not('owner_claim_code', 'is', null)
      .order('id', { ascending: true }).limit(1).maybeSingle());
    if (gift && !member) return reply(buyer, 'Your owner pass is ready. Request to join with this account.', await legacyInvite(gift));
    if (gift && member) await activateGift(gift, buyer, Date.now());
    if (pending && member) await activate(buyer);
    const [latest, legacy] = await Promise.all([
      read(table().select('*').eq('telegram_id', buyer).not('payment_id', 'is', null)
        .not('expires_at', 'is', null).order('expires_at', { ascending: false }).limit(1).maybeSingle()),
      read(supabase.from('telegram_subscriptions').select('*').eq('telegram_user_id', buyer)
        .eq('status', 'active').not('expires_at', 'is', null).order('expires_at', { ascending: false }).limit(1).maybeSingle())
    ]);
    const newerEnd = Date.parse(latest?.expires_at) || 0;
    const olderEnd = Date.parse(legacy?.expires_at) || 0;
    const until = Math.max(newerEnd, olderEnd);
    const formatDate = time => new Intl.DateTimeFormat('en-IN', {
      dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Kolkata'
    }).format(time) + ' IST';
    if (until > Date.now()) {
      const mins = Math.ceil((until - Date.now()) / 60000);
      const status = welcome + 'Your plan is active until ' + formatDate(until) + '.\nTime left: ' +
        Math.floor(mins / 1440) + ' days, ' + Math.floor(mins % 1440 / 60) + ' hours, ' + mins % 60 + ' minutes.';
      if (member) return reply(buyer, status);
      const url = newerEnd >= olderEnd ? await invite(latest) : await legacyInvite(legacy);
      return reply(buyer, status + '\nTap below to rejoin with this Telegram account.', url);
    }
    if (pending) return reply(buyer, 'Payment received. Request access to start your plan.', await invite(pending));
    await reply(buyer, until ? 'Your plan expired on ' + formatDate(until) + '.' : purchases.some(row => row.order_id)
      ? 'No captured payment found yet. If you just paid, check again shortly.'
      : 'No active plan found for this Telegram account.');
  }

  async function legacyInvite(row) {
    if (row.rejoin_invite) return row.rejoin_invite;
    const created = await telegram('createChatInviteLink', {
      chat_id: channel, creates_join_request: true
    });
    const subscriptions = () => supabase.from('telegram_subscriptions');
    const saved = await read(subscriptions().update({ rejoin_invite: created.invite_link })
      .eq('id', row.id).is('rejoin_invite', null).select().maybeSingle());
    return (saved || await read(subscriptions().select('rejoin_invite').eq('id', row.id).single())).rejoin_invite;
  }

  async function recordPayment(payment) {
    if (!payment?.order_id || payment.status !== 'captured') return false;
    const row = await one('order_id', payment.order_id);
    if (!row || payment.amount !== row.amount || payment.currency !== 'INR') return false;
    await read(table().update({ payment_id: payment.id }).eq('token', row.token).is('payment_id', null));
    return true;
  }

  // Prepare a new guest order in one request. Only return it once its receipt is durable.
  api('/api/prepare-order', async (req, res) => {
    const plan = Object.hasOwn(plans, req.body.planId) && plans[req.body.planId];
    if (!plan) return res.status(400).json({ error: 'Select a valid plan.' });
    if (!telegramSecret || !channel) return res.status(503).json({ error: 'Telegram delivery is unavailable.' });
    const token = random();
    const [order] = await Promise.all([
      razorpay.orders.create({ amount: plan.amount, currency: 'INR', receipt: token }),
      botName()
    ]);
    await read(table().insert({ token, start_code: random(), order_id: order.id,
      plan_days: plan.days, amount: plan.amount }));
    res.set('Cache-Control', 'no-store');
    res.json({ token, orderId: order.id, amount: plan.amount, keyId: process.env.RAZORPAY_KEY_ID });
  });

  api('/api/connect', async (req, res) => {
    if (!telegramSecret || !channel) return res.status(503).json({ error: 'Telegram delivery is not configured for this store.' });
    await botName();
    const plan = Object.hasOwn(plans, req.body.planId) && plans[req.body.planId];
    if (!plan) return res.status(400).json({ error: 'Select a valid plan.' });
    const row = { token: random(), start_code: random(), plan_days: plan.days, amount: plan.amount };
    await read(table().insert(row));
    res.json({ token: row.token, url: `https://t.me/${await botName()}?start=${row.start_code}` });
  });

  api('/api/checkout-status', async (req, res) => {
    const row = await one('token', req.body.token || '');
    if (!row) return res.sendStatus(404);
    let paid = Boolean(row.payment_id);
    let processing = false;
    if (row.order_id && !paid) {
      const payments = await razorpay.orders.fetchPayments(row.order_id);
      const captured = payments.items?.find(p => p.status === 'captured' && p.order_id === row.order_id);
      if (captured) paid = await recordPayment(captured);
      processing = payments.items?.some(p => ['captured', 'authorized', 'created'].includes(p.status));
    }
    res.set('Cache-Control', 'no-store');
    res.json({
      expiresAt: row.expires_at || null, expired: Date.parse(row.expires_at) <= Date.now(),
      connected: Boolean(row.telegram_id), paid, processing, ordered: Boolean(row.order_id),
      url: `https://t.me/${await botName()}?start=${row.start_code}`
    });
  });

  api('/api/checkout-order', async (req, res) => {
    const row = await one('token', req.body.token || '');
    if (!row) return res.sendStatus(403);
    if (row.payment_id) return res.json({ paid: true });
    if (!row.order_id) {
      const order = await razorpay.orders.create({ amount: row.amount, currency: 'INR', receipt: row.token });
      const saved = await read(table().update({ order_id: order.id }).eq('token', row.token)
        .is('order_id', null).select().maybeSingle());
      row.order_id = saved?.order_id || (await one('token', row.token)).order_id;
    }
    res.json({ orderId: row.order_id, amount: row.amount, keyId: process.env.RAZORPAY_KEY_ID });
  });

  api('/razorpay-webhook', async (req, res) => {
    if (!webhookSecret || !req.rawBody) return res.sendStatus(503);
    const signature = crypto.createHmac('sha256', webhookSecret).update(req.rawBody).digest('hex');
    if (!matches(req.get('x-razorpay-signature'), signature)) return res.sendStatus(401);
    if (req.body.event === 'payment.captured') await recordPayment(req.body.payload.payment.entity);
    res.sendStatus(200);
  });

  async function handleTelegram(req, res, next) {
    try {
      if (!telegramSecret || !matches(req.get('x-telegram-bot-api-secret-token'), telegramSecret)) {
        return res.sendStatus(401);
      }
      const update = req.body;
      const message = update.message;
      if (message?.chat.type === 'private' && message.from && typeof message.text === 'string') {
        const buyer = message.from.id;
        const code = message.text.match(/^\/start ([\w-]{32})$/)?.[1];
        const gift = message.text.match(/^\/start gift_([\w-]{32})$/)?.[1];
        if (gift) {
          await claimGift(gift, buyer);
        } else if (code) {
          await read(table().update({ telegram_id: buyer }).eq('start_code', code).is('telegram_id', null));
          const linked = await one('start_code', code);
          if (!linked || String(linked.telegram_id) !== String(buyer)) {
            await reply(buyer, 'This private link belongs to another checkout or Telegram account. Contact store support if you need help.');
          } else if (linked.payment_id) {
            await access(buyer, false, 'Congratulations on your purchase! Tap Check Balance anytime.\n');
          } else {
            await reply(buyer, 'Your Telegram account is connected. Return to the website to pay. If you already paid, tap My Access.');
          }
        } else {
          await access(buyer, true);
        }
        return res.sendStatus(200);
      }
      const request = update.chat_join_request;
      if (request && String(request.chat.id) === String(channel) && request.invite_link?.invite_link) {
        const url = request.invite_link.invite_link;
        const row = await one('invite', url);
        const legacy = row ? null : await read(supabase.from('telegram_subscriptions')
          .select('*').eq('rejoin_invite', url).maybeSingle());
        if (!row && !legacy) return next();
        const buyer = request.from.id;
        const eligible = row
          ? String(row.telegram_id) === String(buyer) && row.payment_id &&
            (!row.expires_at || Date.parse(row.expires_at) > Date.now())
          : String(legacy.telegram_user_id) === String(buyer) && ((legacy.status === 'active' &&
            Date.parse(legacy.expires_at) > Date.now()) || (legacy.owner_claim_code && legacy.status === 'pending'));
        const target = { chat_id: channel, user_id: buyer };
        if (!eligible) {
          await telegram('declineChatJoinRequest', target);
          return res.sendStatus(200);
        }
        if (!(await isMember(buyer))) await telegram('approveChatJoinRequest', target);
        if (legacy?.owner_claim_code && legacy.status === 'pending') await activateGift(legacy, buyer, Date.now());
        if (row && !row.expires_at) await activate(buyer);
        await access(buyer, false);
        return res.sendStatus(200);
      }
      return next();
    } catch {
      return res.sendStatus(503);
    }
  }

  let delivering = false;
  async function deliver() {
    if (!telegramSecret || !channel || delivering) return;
    delivering = true;
    try {
      const queue = await read(table().select('*').not('payment_id', 'is', null)
        .not('telegram_id', 'is', null).eq('notified', false).order('created_at'));
      for (const row of queue) {
        try {
          await access(row.telegram_id, false, `Congratulations on your ${row.plan_days}-day purchase! Tap Check Balance anytime.\n`);
          await read(table().update({ notified: true }).eq('token', row.token));
        } catch {
          console.error('Delivery pending for order', row.order_id);
        }
      }
    } catch {
      console.error('Could not load pending payment notifications');
    } finally {
      delivering = false;
    }
  }

  return { handleTelegram, deliver, telegramSecret, createOwnerPass };
};
