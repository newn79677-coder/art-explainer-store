require('dotenv').config();
const express = require('express');
const axios = require('axios');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;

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

app.post('/api/get-access', async (req, res) => {
  try {
    const { name, plan } = req.body;
    const inviteLink = await createOneTimeLink(`${name || 'User'} - ${plan || 'Pass'}`);
    res.json({ success: true, inviteLink });
  } catch (error) {
    console.error(error.response?.data || error.message);
    res.status(500).json({ success: false, message: 'Could not generate invite link' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});