require('dotenv').config();
const express = require('express');
const axios = require('axios');
const path = require('path');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();

app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.static(path.join(__dirname, 'public')));

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
const RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || RAZORPAY_KEY_SECRET;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'juned123';
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const APP_URL = process.env.RENDER_EXTERNAL_URL || 'https://art-explainer.onrender.com';

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID,
  key_secret: RAZORPAY_KEY_SECRET
});

const PLANS = {
  '3days': { amount: 2000, label: '3 Days Starter Pass', days: 3 },
  '7days': { amount: 3900, label: '7 Days Weekly Pass', days: 7 },
  '14days': { amount: 5900, label: '14 Days Standard Pass', days: 14 },
  '1month': { amount: 9900, label: '1 Month VIP Membership', days: 30 },
  '45days': { amount: 12900, label: '45 Days Extended Pass', days: 45 }
};

const generatedOrders = new Map();

// 1-Time Link valid strictly for 1 hour (60 * 60 seconds) to join
async function createOneTimeLink(customerName = 'Member') {
  const expireDate = Math.floor(Date.now() / 1000) + (60 * 60);
  const response = await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/createChatInviteLink`, {
    chat_id: CHANNEL_ID,
    name: customerName.slice(0, 32),
    member_limit: 1,
    expire_date: expireDate
  });
  return response.data.result.invite_link;
}

// Immediately revoke link on Telegram servers after 1st join
async function revokeInviteLink(inviteLink) {
  try {
    await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/revokeChatInviteLink`, {
      chat_id: CHANNEL_ID,
      invite_link: inviteLink
    });
    console.log(`Permanently revoked used link: ${inviteLink}`);
  } catch (err) {
    console.error('Revoke Link Error:', err.response?.data || err.message);
  }
}

async function getOrCreateOrderLink(orderId, plan, customerName) {
  if (orderId && generatedOrders.has(orderId)) {
    return generatedOrders.get(orderId);
  }

  const inviteLink = await createOneTimeLink(`${customerName} (${plan.days}d)`);
  if (orderId) {
    generatedOrders.set(orderId, inviteLink);
    setTimeout(() => generatedOrders.delete(orderId), 24 * 60 * 60 * 1000);
  }

  const { error: dbError } = await supabase
    .from('telegram_subscriptions')
    .insert([{
      invite_link: inviteLink,
      plan_days: plan.days,
      status: 'pending'
    }]);

  if (dbError) {
    console.error('Supabase Insert Error:', dbError.message);
  }

  return inviteLink;
}

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', time: new Date().toISOString() });
});

// Telegram Webhook: Sirf hamare Supabase links ko track karega; Telegram Stars / Cosmofeed ko ignore karega
app.post('/telegram-webhook', async (req, res) => {
  try {
    const update = req.body;
    const chatMember = update.chat_member;

    if (
      chatMember &&
      String(chatMember.chat.id) === String(CHANNEL_ID) &&
      chatMember.new_chat_member?.status === 'member' &&
      chatMember.invite_link?.invite_link
    ) {
      const usedLink = chatMember.invite_link.invite_link;
      const userId = chatMember.new_chat_member.user.id;

      // Check karo ki kya yeh link hamari website/admin panel ne banaya hai
      const { data: sub } = await supabase
        .from('telegram_subscriptions')
        .select('*')
        .eq('invite_link', usedLink)
        .maybeSingle();

      // Agar link Supabase me nahi hai (Telegram Stars / Cosmofeed / Direct Link), toh kuch mat karo!
      if (!sub) {
        console.log(`External joiner ${userId} (Stars/Cosmofeed) allowed without interference.`);
        return res.sendStatus(200);
      }

      // Sirf hamari website ke link ko 1st join par revoke karo
      await revokeInviteLink(usedLink);

      if (sub.status === 'pending') {
        const expiresAt = new Date(Date.now() + sub.plan_days * 24 * 60 * 60 * 1000).toISOString();
        await supabase
          .from('telegram_subscriptions')
          .update({
            telegram_user_id: userId,
            expires_at: expiresAt,
            status: 'active'
          })
          .eq('id', sub.id);
        console.log(`User ${userId} active for ${sub.plan_days} days until ${expiresAt}`);
      } else {
        // Agar hamara hi link pehle se 'active' ya 'expired' ho chuka hai aur 2nd user ghusa, toh kick karo
        await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/banChatMember`, {
          chat_id: CHANNEL_ID,
          user_id: userId
        });
        await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/unbanChatMember`, {
          chat_id: CHANNEL_ID,
          user_id: userId,
          only_if_banned: true
        });
        console.log(`Blocked 2nd user ${userId} on already-used website link ${usedLink}`);
      }
    }
  } catch (err) {
    console.error('Telegram Webhook Error:', err.message);
  }
  res.sendStatus(200);
});

app.post('/razorpay-webhook', async (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_WEBHOOK_SECRET)
      .update(req.rawBody)
      .digest('hex');

    if (signature !== expectedSignature) {
      return res.status(400).send('Invalid signature');
    }

    const event = req.body;
    if (event.event === 'payment.captured') {
      const payment = event.payload.payment.entity;
      const planId = payment.notes?.planId || '1month';
      const customerName = payment.notes?.name || payment.email || payment.contact || 'VIP Member';
      const plan = PLANS[planId] || PLANS['1month'];

      await getOrCreateOrderLink(payment.order_id, plan, customerName);
    }
    res.status(200).json({ status: 'ok' });
  } catch (err) {
    console.error('Razorpay Webhook Error:', err.message);
    res.status(200).json({ status: 'logged' });
  }
});

app.post('/api/create-order', async (req, res) => {
  try {
    const { planId, name } = req.body;
    const validPlanId = PLANS[planId] ? planId : '1month';
    const selectedPlan = PLANS[validPlanId];

    const options = {
      amount: selectedPlan.amount,
      currency: 'INR',
      receipt: `rcpt_${Date.now()}`,
      notes: {
        planId: validPlanId,
        name: name || 'Member'
      }
    };

    const order = await razorpay.orders.create(options);
    res.json({
      orderId: order.id,
      amount: order.amount,
      keyId: RAZORPAY_KEY_ID,
      planLabel: selectedPlan.label
    });
  } catch (error) {
    console.error('Order Error:', error);
    res.status(500).json({ error: 'Failed to create order' });
  }
});

app.post('/api/verify-payment', async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      name,
      planId
    } = req.body;

    const sign = razorpay_order_id + '|' + razorpay_payment_id;
    const expectedSign = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(sign.toString())
      .digest('hex');

    if (razorpay_signature !== expectedSign) {
      return res.status(400).json({ success: false, message: 'Invalid payment signature' });
    }

    let resolvedPlanId = PLANS[planId] ? planId : '1month';
    try {
      const order = await razorpay.orders.fetch(razorpay_order_id);
      if (order?.notes?.planId && PLANS[order.notes.planId]) {
        resolvedPlanId = order.notes.planId;
      }
    } catch (_) {}

    const plan = PLANS[resolvedPlanId];
    const inviteLink = await getOrCreateOrderLink(razorpay_order_id, plan, name || 'User');

    res.json({ success: true, inviteLink, planLabel: plan.label });
  } catch (error) {
    console.error('Verification Error:', error.response?.data || error.message);
    res.status(500).json({ success: false, message: 'Payment verified but link generation failed' });
  }
});

app.post('/api/check-order', async (req, res) => {
  try {
    const { orderId, name } = req.body;
    if (!orderId) return res.json({ success: false });

    const payments = await razorpay.orders.fetchPayments(orderId);
    const captured = payments.items?.find(p => p.status === 'captured');
    if (!captured) return res.json({ success: false });

    const order = await razorpay.orders.fetch(orderId);
    const plan = PLANS[order.notes?.planId] || PLANS['1month'];
    const inviteLink = await getOrCreateOrderLink(orderId, plan, name || 'User');

    res.json({ success: true, inviteLink, planLabel: plan.label });
  } catch (err) {
    res.json({ success: false });
  }
});

app.post('/api/admin/generate-link', async (req, res) => {
  try {
    const { password, days, label } = req.body;
    if (password !== ADMIN_PASSWORD) {
      return res.status(401).json({ success: false, message: 'Wrong password' });
    }

    const planDays = parseInt(days, 10) || 30;
    const inviteLink = await createOneTimeLink(label || `Manual (${planDays}d)`);

    const { error } = await supabase
      .from('telegram_subscriptions')
      .insert([{
        invite_link: inviteLink,
        plan_days: planDays,
        status: 'pending'
      }]);

    if (error) throw error;
    res.json({ success: true, inviteLink });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/pending', async (req, res) => {
  try {
    const { password } = req.body;
    if (password !== ADMIN_PASSWORD) {
      return res.status(401).json({ success: false, message: 'Wrong password' });
    }

    const { data, error } = await supabase
      .from('telegram_subscriptions')
      .select('id, invite_link, plan_days, status, expires_at')
      .order('id', { ascending: false })
      .limit(25);

    if (error) throw error;
    res.json({ success: true, rows: data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Auto-Kick Checker: Har 5 minute me sirf hamare website wale expired members ko remove karega
async function checkExpiredMembers() {
  try {
    const now = new Date().toISOString();
    const { data: expiredSubs, error } = await supabase
      .from('telegram_subscriptions')
      .select('*')
      .eq('status', 'active')
      .lte('expires_at', now);

    if (error || !expiredSubs || expiredSubs.length === 0) return;

    for (const sub of expiredSubs) {
      try {
        await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/banChatMember`, {
          chat_id: CHANNEL_ID,
          user_id: sub.telegram_user_id
        });

        await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/unbanChatMember`, {
          chat_id: CHANNEL_ID,
          user_id: sub.telegram_user_id,
          only_if_banned: true
        });

        await supabase
          .from('telegram_subscriptions')
          .update({ status: 'expired' })
          .eq('id', sub.id);
      } catch (kickErr) {
        console.error(`Failed to remove user ${sub.telegram_user_id}:`, kickErr.response?.data || kickErr.message);
      }
    }
  } catch (err) {
    console.error('Auto-kick loop error:', err.message);
  }
}

async function setupWebhook() {
  try {
    await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`, {
      url: `${APP_URL}/telegram-webhook`,
      allowed_updates: ['chat_member']
    });
    console.log('Telegram chat_member webhook configured successfully.');
  } catch (err) {
    console.error('Webhook setup error:', err.response?.data || err.message);
  }
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`Server running at http://localhost:${PORT}`);
  await setupWebhook();
  checkExpiredMembers();
  setInterval(checkExpiredMembers, 5 * 60 * 1000);
});
