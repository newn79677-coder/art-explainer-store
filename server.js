require('dotenv').config();
const express = require('express');
const axios = require('axios');
const path = require('path');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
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
  '14days': { amount: 5900, label: '14 Days Standard Pass', days: 14 },
  '1month': { amount: 9900, label: '1 Month VIP Membership', days: 30 }
};

async function createOneTimeLink(customerName = 'Member') {
  const expireDate = Math.floor(Date.now() / 1000) + (48 * 3600);
  const response = await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/createChatInviteLink`, {
    chat_id: CHANNEL_ID,
    name: customerName,
    member_limit: 1,
    expire_date: expireDate
  });
  return response.data.result.invite_link;
}

// Telegram Webhook: Jab koi user invite link se channel join karega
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

      const { data: sub } = await supabase
        .from('telegram_subscriptions')
        .select('*')
        .eq('invite_link', usedLink)
        .eq('status', 'pending')
        .single();

      if (sub) {
        const expiresAt = new Date(Date.now() + sub.plan_days * 24 * 60 * 60 * 1000).toISOString();
        await supabase
          .from('telegram_subscriptions')
          .update({
            telegram_user_id: userId,
            expires_at: expiresAt,
            status: 'active'
          })
          .eq('id', sub.id);

        console.log(`User ${userId} joined via ${usedLink}. Expires at: ${expiresAt}`);
      }
    }
  } catch (err) {
    console.error('Webhook Error:', err.message);
  }
  res.sendStatus(200);
});

app.post('/api/create-order', async (req, res) => {
  try {
    const { planId } = req.body;
    const selectedPlan = PLANS[planId] || PLANS['1month'];

    const options = {
      amount: selectedPlan.amount,
      currency: 'INR',
      receipt: `rcpt_${Date.now()}`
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

    const plan = PLANS[planId] || PLANS['1month'];
    const inviteLink = await createOneTimeLink(`${name || 'User'} (${plan.label})`);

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

    res.json({ success: true, inviteLink });
  } catch (error) {
    console.error('Verification Error:', error.response?.data || error.message);
    res.status(500).json({ success: false, message: 'Payment verified but link generation failed' });
  }
});

// Auto-Kick Checker: Har 5 minute me expired members ko channel se remove karega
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

        console.log(`Removed expired user ${sub.telegram_user_id}`);
      } catch (kickErr) {
        console.error(`Failed to remove user ${sub.telegram_user_id}:`, kickErr.response?.data || kickErr.message);
      }
    }
  } catch (err) {
    console.error('Auto-kick loop error:', err.message);
  }
}

// Server start hote hi Telegram Webhook register karna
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
