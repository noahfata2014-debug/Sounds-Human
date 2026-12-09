# Sounds Human on Vercel (no terminal needed)

Paying on Stripe switches the plan on for the account that paid, automatically.

## Files
- `public/index.html`: the website
- `api/[...path].js`: the server (accounts, rewriter, word limits, reviews, password reset, Stripe webhook)
- `package.json`, `vercel.json`: config

## Setup

### 1. Put the files on GitHub
1. Make a free account at github.com and create a new **private** repository.
2. Choose "uploading an existing file" and drag in everything from this folder
   (keep the `api` and `public` folders). Commit.

### 2. Import it into Vercel
1. Sign in at vercel.com with GitHub, then Add New > Project and pick the repository.
2. Leave every setting as it is and press Deploy. (The first deploy won't fully work yet. That's fine.)

### 3. Add the database
In your Vercel project: Storage > Create Database > **Upstash Redis** (free plan) > connect it to the project.
This adds the database keys for you automatically.

### 4. Add settings
Project > Settings > Environment Variables. Add these:

| Name | Value |
|---|---|
| ANTHROPIC_API_KEY | your key from console.anthropic.com |
| STRIPE_WEBHOOK_SECRET | from step 6 below (`whsec_...`) |
| SITE_URL | your site address, like https://sounds-human.vercel.app (no slash at the end) |
| PRO_AMOUNT | 2999 (price in cents) |
| MAX_AMOUNT | 6999 (price in cents) |
| RESEND_API_KEY | optional, for password reset emails (resend.com) |
| RESEND_FROM | optional, like `Sounds Human <hello@yourdomain.com>` (domain verified in Resend) |

Then Deployments > the latest one > Redeploy, so the settings take effect.

### 5. Check the site
Open your site address, create an account, and humanize something.

### 6. Connect Stripe
In Stripe: Developers > Webhooks > Add endpoint.
- URL: your site address + `/api/stripe-webhook`
- Events: `checkout.session.completed` and `customer.subscription.deleted`
- Copy the signing secret (`whsec_...`) into STRIPE_WEBHOOK_SECRET in Vercel, then redeploy.

### 7. Test in Stripe's test mode first
Use test-mode payment links and card 4242 4242 4242 4242. The plan should switch to Pro within a few seconds.
Note: test and live mode have different webhook secrets and different payment links. Switch both when you go live.

## Good to know
- Each rewrite costs you Anthropic credit. Max is unlimited, so consider a cap.
- Plans are decided by the amount paid. If you add coupons or other prices, update the amounts.
- Rewrite history stays on each person's device. Accounts, plans and reviews are in the database.
- Reset links work once, for one hour, and sign the account out on other devices.
