// ============================================================
// Art Explainer — Automated Paid Telegram Subscription System
// Node.js + Express + Supabase + Razorpay + Telegram Bot API
// ============================================================

require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;
const RENDER_URL = process.env.RENDER_EXTERNAL_URL || 'https://art-explainer.onrender.com';

// ============================================================
// ENV VALIDATION
// ============================================================
const REQUIRED_ENV = [
  'BOT_TOKEN', 'CHANNEL_ID',
  'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET',
  'ADMIN_PASSWORD', 'SUPABASE_URL', 'SUPABASE_KEY'
];
const missing = REQUIRED_ENV.filter(k => !process.env[k]);
if (missing.length) {
  console.error('❌ Missing env vars:', missing.join(', '));
  process.exit(1);
}

// ============================================================
// SUPABASE CLIENT
// ============================================================
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
  auth: { persistSession: false }
});

// ============================================================
// PLANS CONFIG
// ============================================================
const PLANS = {
  '3days':  { amount: 2000,  days: 3,  label: '3 Days Starter Pass' },
  '7days':  { amount: 3900,  days: 7,  label: '7 Days Weekly Pass' },
  '14days': { amount: 5900,  days: 14, label: '14 Days Standard Pass' },
  '1month': { amount: 9900,  days: 30, label: '1 Month VIP Membership' },
  '45days': { amount: 12900, days: 45, label: '45 Days Extended Pass' }
};

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;

// ============================================================
// MIDDLEWARE
// ============================================================
// IMPORTANT: Raw body for Razorpay webhook — MUST come BEFORE express.json()
app.post('/razorpay-webhook',
  express.raw({ type: 'application/json' }),
  handleRazorpayWebhook
);

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// HELPERS
// ============================================================

// Normalize t.me invite link → just the code (for external-subscriber protection)
function normalizeInvite(u) {
  if (!u) return '';
  return String(u)
    .replace(/^https?:\/\/t\.me\//i, '')
    .replace(/^\+/, '')
    .replace(/\/+$/, '')
    .trim();
}

// Safe Telegram API call — never throws, returns { ok, result, error }
async function tg(method, body) {
  try {
    const res = await fetch(`${TG_API}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    const data = await res.json();
    if (!data.ok) {
      console.warn(`⚠️ Telegram ${method} failed:`, data.description);
    }
    return data;
  } catch (err) {
    console.error(`❌ Telegram ${method} exception:`, err.message);
    return { ok: false, description: err.message };
  }
}

// Create a single-use time-bound invite link (2h buffer to prevent expiry-race)
async function createOneTimeLink() {
  const res = await tg('createChatInviteLink', {
    chat_id: CHANNEL_ID,
    member_limit: 1,
    expire_date: Math.floor(Date.now() / 1000) + 7200, // 2 hours
    name: `ArtExplainer-${Date.now()}`
  });
  if (!res.ok) throw new Error(`createChatInviteLink failed: ${res.description}`);
  return res.result.invite_link;
}

// Idempotent link generation keyed on Razorpay order_id (Supabase-backed)
async function getOrCreateOrderLink(orderId, planId, buyerName = '') {
  const plan = PLANS[planId];
  if (!plan) throw new Error(`Unknown planId: ${planId}`);

  // Check if a row already exists for this order
  const { data: existing, error: selErr } = await supabase
    .from('telegram_subscriptions')
    .select('*')
    .eq('razorpay_order_id', orderId)
    .maybeSingle();

  if (selErr) throw selErr;
  if (existing?.invite_link) {
    return { invite_link: existing.invite_link, plan_days: existing.plan_days };
  }

  // Create fresh link
  const invite_link = await createOneTimeLink();

  const { data, error } = await supabase
    .from('telegram_subscriptions')
    .insert({
      invite_link,
      plan_days: plan.days,
      status: 'pending',
      razorpay_order_id: orderId,
      buyer_name: buyerName || null
    })
    .select()
    .single();

  if (error) {
    // Unique-constraint race → fetch the winner row
    if (error.code === '23505') {
      const { data: row } = await supabase
        .from('telegram_subscriptions')
        .select('*')
        .eq('razorpay_order_id', orderId)
        .maybeSingle();
      if (row) return { invite_link: row.invite_link, plan_days: row.plan_days };
    }
    throw error;
  }
  return { invite_link: data.invite_link, plan_days: data.plan_days };
}

// ============================================================
// RAZORPAY HELPERS
// ============================================================
const RZP_AUTH = 'Basic ' + Buffer.from(
  `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`
).toString('base64');

async function razorpayRequest(pathname, method = 'GET', body = null) {
  const res = await fetch(`https://api.razorpay.com/v1${pathname}`, {
    method,
    headers: {
      'Authorization': RZP_AUTH,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Razorpay ${pathname}: ${data?.error?.description || res.status}`);
  return data;
}

// ============================================================
// API — ORDER CREATION
// ============================================================
app.post('/api/create-order', async (req, res) => {
  try {
    const { planId, name } = req.body || {};
    const plan = PLANS[planId];
    if (!plan) return res.status(400).json({ error: 'Invalid plan' });

    const order = await razorpayRequest('/orders', 'POST', {
      amount: plan.amount,
      currency: 'INR',
      receipt: `rcpt_${Date.now()}`,
      notes: { planId, name: name || '' }
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
      planLabel: plan.label
    });
  } catch (err) {
    console.error('create-order error:', err);
    res.status(500).json({ error: 'Order creation failed' });
  }
});

// ============================================================
// API — PAYMENT VERIFICATION (primary path)
// ============================================================
app.post('/api/verify-payment', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing fields' });
    }

    // HMAC verify
    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expected !== razorpay_signature) {
      return res.status(400).json({ error: 'Signature mismatch' });
    }

    // Fetch authoritative planId from order notes
    const order = await razorpayRequest(`/orders/${razorpay_order_id}`);
    const planId = order?.notes?.planId;
    const buyerName = order?.notes?.name || '';
    if (!planId || !PLANS[planId]) {
      return res.status(400).json({ error: 'Plan missing in order notes' });
    }

    const { invite_link, plan_days } = await getOrCreateOrderLink(
      razorpay_order_id, planId, buyerName
    );

    res.json({ success: true, invite_link, plan_days });
  } catch (err) {
    console.error('verify-payment error:', err);
    res.status(500).json({ error: 'Verification failed' });
  }
});

// ============================================================
// API — CHECK ORDER (modal-dismiss fallback)
// ============================================================
app.post('/api/check-order', async (req, res) => {
  try {
    const { orderId } = req.body || {};
    if (!orderId) return res.status(400).json({ error: 'Missing orderId' });

    // Is there a captured payment on Razorpay side?
    const payments = await razorpayRequest(`/orders/${orderId}/payments`);
    const captured = (payments.items || []).find(p => p.status === 'captured');
    if (!captured) {
      return res.status(404).json({ error: 'No captured payment yet' });
    }

    const order = await razorpayRequest(`/orders/${orderId}`);
    const planId = order?.notes?.planId;
    const buyerName = order?.notes?.name || '';
    if (!planId || !PLANS[planId]) {
      return res.status(400).json({ error: 'Plan missing in order notes' });
    }

    const { invite_link, plan_days } = await getOrCreateOrderLink(
      orderId, planId, buyerName
    );
    res.json({ success: true, invite_link, plan_days });
  } catch (err) {
    console.error('check-order error:', err);
    res.status(500).json({ error: 'Check failed' });
  }
});

// ============================================================
// RAZORPAY WEBHOOK (server-side backup) — RAW BODY REQUIRED
// ============================================================
async function handleRazorpayWebhook(req, res) {
  try {
    const signature = req.headers['x-razorpay-signature'];
    if (!signature) return res.status(400).send('No signature');

    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(req.body) // raw Buffer
      .digest('hex');

    if (expected !== signature) {
      console.warn('⚠️ Razorpay webhook: bad signature');
      return res.status(400).send('Bad signature');
    }

    // ACK immediately — then process
    res.sendStatus(200);

    const payload = JSON.parse(req.body.toString());
    if (payload.event !== 'payment.captured') return;

    const payment = payload.payload?.payment?.entity;
    if (!payment) return;

    const orderId = payment.order_id;
    if (!orderId) return;

    // Fetch order for plan info
    const order = await razorpayRequest(`/orders/${orderId}`);
    const planId = order?.notes?.planId;
    const buyerName = order?.notes?.name || '';
    if (!planId || !PLANS[planId]) return;

    // Idempotent — safe to call repeatedly
    await getOrCreateOrderLink(orderId, planId, buyerName);
    console.log(`✅ Webhook: link ready for order ${orderId}`);
  } catch (err) {
    console.error('razorpay-webhook error:', err.message);
  }
}

// ============================================================
// TELEGRAM WEBHOOK — chat_member updates
// ============================================================
app.post('/telegram-webhook', (req, res) => {
  res.sendStatus(200); // ACK immediately (Telegram requires fast response)
  handleTelegramUpdate(req.body).catch(e =>
    console.error('telegram update handler error:', e.message)
  );
});

async function handleTelegramUpdate(update) {
  const cm = update?.chat_member;
  if (!cm) return;

  const oldStatus = cm.old_chat_member?.status;
  const newStatus = cm.new_chat_member?.status;
  const userId = cm.new_chat_member?.user?.id;

  // Only act on genuine joins
  if (newStatus !== 'member') return;
  if (oldStatus === 'member' || oldStatus === 'administrator' || oldStatus === 'creator') return;
  if (!userId) return;

  const usedLink = cm.invite_link?.invite_link;
  if (!usedLink) {
    console.log(`ℹ️ User ${userId} joined via public link — skipping`);
    return;
  }

  const usedCode = normalizeInvite(usedLink);

  // External subscriber protection — is this our website link?
  const { data: row, error } = await supabase
    .from('telegram_subscriptions')
    .select('*')
    .filter('invite_link', 'ilike', `%${usedCode}`)
    .maybeSingle();

  if (error) {
    console.error('supabase lookup error:', error.message);
    return;
  }

  if (!row) {
    // Joined via Stars / Cosmofeed / external — do NOT touch
    console.log(`ℹ️ External join detected (${usedCode}) — user ${userId} not managed`);
    return;
  }

  // 1) Immediately revoke the invite link (kill forwarding)
  await tg('revokeChatInviteLink', {
    chat_id: CHANNEL_ID,
    invite_link: usedLink
  });

  // 2) Duplicate-joiner check
  if (row.status !== 'pending') {
    // Someone reused a stale link — remove immediately
    await tg('banChatMember', { chat_id: CHANNEL_ID, user_id: userId });
    await tg('unbanChatMember', { chat_id: CHANNEL_ID, user_id: userId, only_if_banned: true });
    console.log(`🚫 Duplicate joiner ${userId} removed (row status=${row.status})`);
    return;
  }

  // 3) Activate subscription
  const expiresAt = new Date(Date.now() + row.plan_days * 24 * 60 * 60 * 1000).toISOString();

  const { error: updErr } = await supabase
    .from('telegram_subscriptions')
    .update({
      telegram_user_id: userId,
      expires_at: expiresAt,
      status: 'active'
    })
    .eq('id', row.id);

  if (updErr) {
    console.error('activation update error:', updErr.message);
    // Rollback: kick user so link cannot be reused again
    await tg('banChatMember', { chat_id: CHANNEL_ID, user_id: userId });
    await tg('unbanChatMember', { chat_id: CHANNEL_ID, user_id: userId, only_if_banned: true });
    return;
  }

  console.log(`✅ Activated user ${userId} for ${row.plan_days} days (expires ${expiresAt})`);
}

// ============================================================
// EXPIRY CHECKER
// ============================================================
let isCheckingExpiry = false;

async function checkExpiredMembers() {
  if (isCheckingExpiry) return;
  isCheckingExpiry = true;
  try {
    const { data: rows, error } = await supabase
      .from('telegram_subscriptions')
      .select('*')
      .eq('status', 'active')
      .lte('expires_at', new Date().toISOString());

    if (error) {
      console.error('expiry query error:', error.message);
      return;
    }

    for (const row of rows || []) {
      if (!row.telegram_user_id) continue;

      await tg('banChatMember', {
        chat_id: CHANNEL_ID,
        user_id: row.telegram_user_id
      });
      await tg('unbanChatMember', {
        chat_id: CHANNEL_ID,
        user_id: row.telegram_user_id,
        only_if_banned: true
      });

      await supabase
        .from('telegram_subscriptions')
        .update({ status: 'expired' })
        .eq('id', row.id);

      console.log(`⏰ Expired user ${row.telegram_user_id} (row ${row.id})`);
    }
  } catch (err) {
    console.error('checkExpiredMembers error:', err.message);
  } finally {
    isCheckingExpiry = false;
  }
}

// ============================================================
// ADMIN API
// ============================================================
function requireAdmin(req, res, next) {
  const pwd = req.headers['x-admin-password'] || req.body?.password;
  if (pwd !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

app.post('/api/admin/generate-link', requireAdmin, async (req, res) => {
  try {
    const { days } = req.body || {};
    const valid = [3, 14, 30, 45];
    if (!valid.includes(Number(days))) {
      return res.status(400).json({ error: 'days must be 3, 14, 30 or 45' });
    }

    const invite_link = await createOneTimeLink();
    const { data, error } = await supabase
      .from('telegram_subscriptions')
      .insert({
        invite_link,
        plan_days: Number(days),
        status: 'pending',
        razorpay_order_id: `admin_${Date.now()}`
      })
      .select()
      .single();

    if (error) throw error;
    res.json({ success: true, invite_link: data.invite_link, plan_days: data.plan_days });
  } catch (err) {
    console.error('admin generate-link error:', err);
    res.status(500).json({ error: 'Failed to generate link' });
  }
});

app.post('/api/admin/pending', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('telegram_subscriptions')
      .select('*')
      .order('id', { ascending: false })
      .limit(25);
    if (error) throw error;
    res.json({ success: true, rows: data });
  } catch (err) {
    console.error('admin pending error:', err);
    res.status(500).json({ error: 'Failed to fetch' });
  }
});

// ============================================================
// HEALTH + WEBHOOK SETUP
// ============================================================
app.get('/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

app.get('/setup-webhook', async (req, res) => {
  const tgHook = await tg('setWebhook', {
    url: `${RENDER_URL}/telegram-webhook`,
    allowed_updates: ['message', 'chat_member', 'my_chat_member']
  });
  res.json({ telegram: tgHook });
});

// ============================================================
// STARTUP
// ============================================================
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`🌐 Public URL: ${RENDER_URL}`);

  // Startup expiry sweep + 5-min interval (backup to cron)
  checkExpiredMembers();
  setInterval(checkExpiredMembers, 5 * 60 * 1000);

  // Auto-register webhooks
  tg('setWebhook', {
    url: `${RENDER_URL}/telegram-webhook`,
    allowed_updates: ['message', 'chat_member', 'my_chat_member']
  }).then(r => console.log('Telegram webhook:', r.ok ? '✅ set' : `❌ ${r.description}`));
});

// ============================================================
// CRON EXPIRY ENDPOINT (for UptimeRobot / cron-job.org)
// ============================================================
app.get('/api/cron/expire', async (req, res) => {
  const secret = req.headers['x-cron-secret'];
  if (secret !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  await checkExpiredMembers();
  res.json({ ok: true });
});

// ============================================================
// GLOBAL ERROR HANDLER
// ============================================================
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err?.message || err);
});
