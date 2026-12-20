# AESTOW ORIGINALS — Storefront + Cashfree + Supabase

Storefront (`/`), Admin (`/admin`), Node/Express backend. Data lives in Supabase, payments via Cashfree.

## Deploy (all free, works from a phone)

### 1. Supabase (database)
1. supabase.com -> New project (free).
2. SQL Editor -> New query -> paste everything from `supabase-schema.sql` -> Run.
3. Project Settings -> API: copy **Project URL** and the **service_role** key (keep it secret!).

### 2. GitHub
Create a repo and upload all files in this folder (NOT `.env`, NOT `node_modules`). All files sit in one flat folder, no sub-folders..

### 3. Render
1. render.com -> New -> Web Service -> connect your GitHub repo.
2. Build command: `npm install`   Start command: `npm start`   Plan: Free.
3. Environment variables:
   - `ADMIN_SECRET_KEY` = a strong password for /admin
   - `CASHFREE_ENV` = `sandbox` (test) or `production`
   - `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY` = from Cashfree dashboard
   - `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`
   - `PUBLIC_BASE_URL` = your Render URL, e.g. `https://aestow.onrender.com` (set after first deploy, then redeploy)
4. Products are copied into Supabase automatically on first start.

### 4. Cashfree webhook
Cashfree dashboard -> Developers -> Webhooks -> add `https://YOUR-URL/api/cashfree-webhook` (Payment Success event).
This marks orders paid even if the customer closes the tab.

### Test
Sandbox mode: place an order with Cashfree test UPI/card, then check `/admin`.

## Notes
- Render free sleeps after ~15 min idle (first visit is slow). Free Supabase projects pause after ~1 week of no activity — open the dashboard and click Restore.
- Go live only after testing: switch `CASHFREE_ENV=production` with production keys.
