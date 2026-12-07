# ART Explainer Render store

1. Back up the existing Supabase database, then run store.sql in its SQL Editor. This adds checkout storage and an activation function. Existing subscription rows and dates are preserved.
2. Use Node 22 or newer. Run npm install to install dependencies and generate a new lockfile. The original lockfile omitted two runtime packages.
3. Keep the existing Render settings and set ADMIN_PASSWORD for admin access. STORE_BOT_USERNAME and TELEGRAM_WEBHOOK_SECRET are optional overrides. Set RAZORPAY_WEBHOOK_SECRET for automatic payment notifications. Without it the status check verifies captured payments with Razorpay. Set RENDER_EXTERNAL_URL to the public HTTPS service URL. Use a server-only Supabase service role key in SUPABASE_KEY. The Telegram webhook secret must use only letters, digits, hyphens and underscores.
4. Give the Render bot channel admin access with permission to invite users and approve join requests. Set the Razorpay webhook to /razorpay-webhook on your Render URL and subscribe to payment.captured. Keep the same secret in Razorpay and Render.
5. Before sending buyers to the store, test both Pay and Connect Telegram first. Close the page after paying, reopen it in the same browser, and check that Join Telegram returns. Tap Start in the bot with the intended account, then Request to Join. Verify the congratulatory message and Check Balance. Verify a second account cannot claim a bound order. Test an existing member's renewal too.

The expiry preview endpoint is POST /api/admin/expiry-preview with the admin password in the JSON body. It reports expired row counts, which can include more than one order for the same member. Expiry removal requires review until you have a reliable source for overlapping Cosmos and Stars access. Neither old nor new records are automatically removed by this release.

For older purchases, verify the captured Razorpay receipt and buyer ownership and check previous fulfillment before issuing an invite from the existing Store Admin panel. Resolve in-flight orders from the old checkout against the Razorpay dashboard. New checkout records start with this release.


## Guest purchases

Buyers can pay immediately. The website checks the captured payment on the server and displays a personal Join Telegram button. Telegram opens the bot so the buyer can tap Start and claim the purchase. The first account to claim an unlinked checkout owns it. Keep the personal link private. A channel invite from the bot is restricted to that registered account. Pre-connected buyers also receive their invite by bot message when payment is captured.

Returning to the same browser restores the last selected plan and order. For a different device or lost browser data, a connected buyer can use My Access. A guest who has never linked Telegram needs store support to verify ownership using the payment receipt. Existing database tables and the original store.sql migration are compatible with this release.

