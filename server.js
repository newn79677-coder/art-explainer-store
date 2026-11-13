require('dotenv').config();
const express = require('express');
const axios = require('axios');
const path = require('path');
const Razorpay = require('razorpay');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;

const razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID,
  key_secret: RAZORPAY_KEY_SECRET
});

const PLANS = {
  '3days': { amount: 2000, label: '3 Days Starter Pass' },
  '14days': { amount: 5900, label: '14 Days Standard Pass' },
  '1month': { amount: 9900, label: '1 Month VIP Membership' }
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

    const planLabel = PLANS[planId]?.label || 'VIP Pass';
    const inviteLink = await createOneTimeLink(`${name || 'User'} (${planLabel})`);

    res.json({ success: true, inviteLink });
  } catch (error) {
    console.error('Verification Error:', error.response?.data || error.message);
    res.status(500).json({ success: false, message: 'Payment verified but link generation failed' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});