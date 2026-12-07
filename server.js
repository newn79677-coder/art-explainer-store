require('dotenv').config();
const express = require('express');
const axios = require('axios');
const path = require('path');
const Razorpay = require('razorpay');
const registerStore = require('./store');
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
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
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

async function telegram(method, body) {
  const response = await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, body, { timeout: 10000 });
  return response.data.result;
}

const store = registerStore(app, { supabase, razorpay, plans: PLANS, telegram });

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

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', time: new Date().toISOString() });
});

// Telegram Webhook: Sirf hamare Supabase links ko track karega; Telegram Stars / Cosmofeed ko ignore karega
app.post('/telegram-webhook', store.handleTelegram, async (req, res) => {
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
      const { data: sub, error } = await supabase
        .from('telegram_subscriptions')
        .select('*')
        .eq('invite_link', usedLink)
        .maybeSingle();

      // Agar link Supabase me nahi hai (Telegram Stars / Cosmofeed / Direct Link), toh kuch mat karo!
      if (error) throw error;
      if (!sub) {
        console.log(`External joiner ${userId} (Stars/Cosmofeed) allowed without interference.`);
        return res.sendStatus(200);
      }

      if (sub.status === 'pending') {
        const joinedAt = Number(chatMember.date) * 1000 || Date.now();
        const expiresAt = new Date(joinedAt + sub.plan_days * 86400000).toISOString();
        const { error: updateError } = await supabase.from('telegram_subscriptions')
          .update({ telegram_user_id: userId, expires_at: expiresAt, status: 'active' })
          .eq('id', sub.id).eq('status', 'pending');
        if (updateError) throw updateError;
      }
      await revokeInviteLink(usedLink);
    }
    res.sendStatus(200);
  } catch {
    res.sendStatus(503);
  }
});

app.post('/api/admin/generate-link', async (req, res) => {
  try {
    const { password, days, label } = req.body;
    if (!ADMIN_PASSWORD || password !== ADMIN_PASSWORD) {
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
    if (!ADMIN_PASSWORD || password !== ADMIN_PASSWORD) {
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

app.post('/api/admin/expiry-preview', async (req, res) => {
  if (!ADMIN_PASSWORD || req.body.password !== ADMIN_PASSWORD) return res.sendStatus(401);
  const now = new Date().toISOString();
  const [legacy, current] = await Promise.all([
    supabase.from('telegram_subscriptions').select('*', { count: 'exact', head: true })
      .eq('status', 'active').lte('expires_at', now),
    supabase.from('store_checkouts').select('*', { count: 'exact', head: true })
      .lte('expires_at', now)
  ]);
  if (legacy.error || current.error) return res.sendStatus(503);
  res.json({ expiredLegacyRows: legacy.count, expiredOrderRows: current.count, removalMode: 'review' });
});

async function setupWebhook() {
  if (!process.env.TELEGRAM_WEBHOOK_SECRET) return;
  try {
    await telegram('setWebhook', {
      url: `${APP_URL}/telegram-webhook`,
      secret_token: process.env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ['message', 'chat_member', 'chat_join_request']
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
  void store.deliver();
  setInterval(store.deliver, 15000);
});
