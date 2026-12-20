require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_SECRET_KEY || '';
if (ADMIN_KEY.length < 10) {
  console.error('ADMIN_SECRET_KEY missing or too short (min 10 chars). Set it in .env / Render environment.');
  process.exit(1);
}

const CASHFREE_ENV = (process.env.CASHFREE_ENV || 'sandbox').toLowerCase();
const CASHFREE_BASE = CASHFREE_ENV === 'production'
  ? 'https://api.cashfree.com/pg'
  : 'https://sandbox.cashfree.com/pg';
const CASHFREE_APP_ID = process.env.CASHFREE_APP_ID || '';
const CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY || '';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';

const VALID_STOCK = new Set(['IN_STOCK', 'LOW_STOCK', 'SOLD_OUT']);
const VALID_SIZES = new Set(['S', 'M', 'L', 'XL', 'XXL']);
const PAID_STATES = ['PAID', 'SHIPPED', 'DELIVERED'];

app.use(cors());
// Photo uploads send base64 JSON, so allow a bigger body on this route only
app.use('/api/admin/upload', express.json({ limit: '8mb' }));
// Keep raw body for Cashfree webhook signature check
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); } }));
// Flat project: serve only the pages and image files (never server.js / env / seed)
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get(/^\/([A-Za-z0-9_-]+\.(?:png|jpe?g|webp|gif|svg))$/i, (req, res) => {
  res.sendFile(path.join(__dirname, req.params[0]), err => { if (err) res.status(404).end(); });
});

// ---------- Supabase (REST) ----------
async function sb(method, table, { query = '', body, prefer } = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error('Supabase not configured (SUPABASE_URL / SUPABASE_SERVICE_KEY)');
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, {
    method,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: prefer || 'return=representation'
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${table}: ${text || res.status}`);
  return text ? JSON.parse(text) : [];
}
const upsert = (table, rows) => sb('POST', table, { body: rows, prefer: 'resolution=merge-duplicates,return=representation' });

async function getSettings() {
  const rows = await sb('GET', 'settings', { query: '?id=eq.1' });
  return rows[0]?.data || {};
}
const saveSettings = (data) => upsert('settings', [{ id: 1, data }]);

async function getProducts() {
  const rows = await sb('GET', 'products', { query: '?order=position.asc' });
  return rows.map(r => r.data);
}
async function saveProduct(prod, position) {
  const existing = position === undefined
    ? (await sb('GET', 'products', { query: `?id=eq.${encodeURIComponent(prod.id)}&select=position` }))[0]
    : null;
  await upsert('products', [{ id: prod.id, position: position ?? existing?.position ?? 0, data: prod }]);
}
async function getOrder(id) {
  const rows = await sb('GET', 'orders', { query: `?id=eq.${encodeURIComponent(id)}` });
  return rows[0]?.data || null;
}
async function saveOrder(order) {
  await upsert('orders', [{ id: order.id, status: order.status, created_at: order.createdAt, data: order }]);
}

// First run: copy products/settings from data/store.json into Supabase
async function seedIfEmpty() {
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
  if (!Object.keys(await getSettings()).length) await saveSettings(seed.settings || {});
  const existing = await sb('GET', 'products', { query: '?select=id&limit=1' });
  if (!existing.length && Array.isArray(seed.products)) {
    await upsert('products', seed.products.map((p, i) => ({ id: p.id, position: i, data: p })));
    console.log(`Seeded ${seed.products.length} products into Supabase`);
  }
}

// ---------- Supabase Storage (permanent product photos) ----------
const IMAGE_BUCKET = 'product-images';
async function ensureImageBucket() {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  const res = await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: IMAGE_BUCKET, name: IMAGE_BUCKET, public: true })
  });
  if (!res.ok) {
    const t = await res.text();
    if (!/already exists|Duplicate/i.test(t)) console.error('Image bucket setup failed:', t);
  }
}
function isValidImageRef(v) {
  const s = String(v || '').trim();
  if (!s) return false;
  return /^\/[A-Za-z0-9_-]+\.(?:png|jpe?g|webp|gif|svg)$/i.test(s) || (/^https?:\/\//i.test(s) && isSafeHttpUrl(s));
}

// ---------- helpers ----------
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function parseSpotifyEmbed(url) {
  if (!url) return '';
  const m = String(url).trim().match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?(track|album|playlist)\/([a-zA-Z0-9]+)/i);
  if (!m) return '';
  return `https://open.spotify.com/embed/${m[1].toLowerCase()}/${m[2]}?utm_source=generator&theme=0`;
}
function isSafeHttpUrl(url) {
  if (!url) return true;
  try { const p = new URL(url); return p.protocol === 'https:' || p.protocol === 'http:'; } catch { return false; }
}
function clean(v, max = 200) { return String(v || '').replace(/[<>]/g, '').trim().slice(0, max); }
const asyncRoute = (fn) => (req, res) => fn(req, res).catch(err => {
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

async function pushNotification(order) {
  const name = order.customer?.name || 'Customer';
  await upsert('notifications', [{
    id: `notif_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    created_at: new Date().toISOString(),
    data: {
      orderId: order.id,
      message: `New order from ${name} — ₹${Number(order.totalINR || 0).toLocaleString('en-IN')}`,
      read: false,
      createdAt: new Date().toISOString()
    }
  }]);
}

// Mark order paid exactly once (used by verify + webhook)
async function applyCashfreeStatus(orderId, cfStatus) {
  const order = await getOrder(orderId);
  if (!order) return null;
  const wasPaid = PAID_STATES.includes(order.status);
  if (!wasPaid && order.status !== cfStatus) {
    order.status = cfStatus;
    if (cfStatus === 'PAID') order.paidAt = new Date().toISOString();
    await saveOrder(order);
    if (cfStatus === 'PAID') await pushNotification(order);
  }
  return order;
}

function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (!key || !safeEqual(key, ADMIN_KEY)) return res.status(401).json({ error: 'Unauthorized: Invalid admin key' });
  next();
}

// ---------- PUBLIC ROUTES ----------
app.get('/healthz', (req, res) => res.send('ok'));

app.get('/api/store', asyncRoute(async (req, res) => {
  const [settings, products] = await Promise.all([getSettings(), getProducts()]);
  res.json({ settings, products, cashfreeMode: CASHFREE_ENV });
}));

// Public tracking: needs the long random Order ID; returns minimal info
app.get('/api/orders/track/:orderId', asyncRoute(async (req, res) => {
  const order = await getOrder(String(req.params.orderId || '').trim());
  if (!order || order.status === 'PENDING') {
    return res.status(404).json({ error: 'Order not found. Please check your Order ID.' });
  }
  const firstName = String(order.customer?.name || 'Customer').split(' ')[0];
  res.json({
    id: order.id,
    status: order.status,
    totalINR: order.totalINR,
    items: order.items,
    customerName: firstName,
    trackingId: order.trackingId || '',
    trackingUrl: order.trackingUrl || '',
    createdAt: order.createdAt,
    shippedAt: order.shippedAt || null,
    deliveredAt: order.deliveredAt || null
  });
}));

app.post('/api/create-order', asyncRoute(async (req, res) => {
  const { items, customer } = req.body || {};
  if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
    return res.status(400).json({ error: 'Cart is empty' });
  }
  if (!CASHFREE_APP_ID || !CASHFREE_SECRET_KEY) {
    return res.status(503).json({ error: 'Payments are not configured yet.' });
  }
  const name = clean(customer?.name, 80);
  const email = clean(customer?.email, 120);
  const phone = String(customer?.phone || '').replace(/\D/g, '').slice(-10);
  const address = clean(customer?.address, 300);
  const city = clean(customer?.city, 80);
  const pincode = String(customer?.pincode || '').replace(/\D/g, '');
  if (!name || !/^\S+@\S+\.\S+$/.test(email) || phone.length !== 10 || !address || !city || pincode.length !== 6) {
    return res.status(400).json({ error: 'Please fill name, email, 10-digit phone, address, city and 6-digit pincode.' });
  }

  const products = await getProducts();
  let totalINR = 0;
  const normalizedItems = [];
  for (const item of items) {
    const prod = products.find(p => p.id === item.id);
    if (!prod) return res.status(400).json({ error: 'A product in your bag is no longer available.' });
    if (prod.stockStatus === 'SOLD_OUT') return res.status(400).json({ error: `${prod.title} is currently Sold Out` });
    const size = VALID_SIZES.has(item.size) ? item.size : 'M';
    const qty = Math.max(1, Math.min(20, parseInt(item.qty, 10) || 1));
    totalINR += prod.price * qty;
    normalizedItems.push({ id: prod.id, title: prod.title, size, qty, price: prod.price });
  }

  const orderId = `aestow_${crypto.randomBytes(8).toString('hex')}`;
  const cfRes = await fetch(`${CASHFREE_BASE}/orders`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-version': '2023-08-01',
      'x-client-id': CASHFREE_APP_ID,
      'x-client-secret': CASHFREE_SECRET_KEY
    },
    body: JSON.stringify({
      order_id: orderId,
      order_amount: Number(totalINR.toFixed(2)),
      order_currency: 'INR',
      customer_details: { customer_id: `cust_${crypto.randomBytes(6).toString('hex')}`, customer_name: name, customer_email: email, customer_phone: phone },
      order_meta: {
        return_url: `${PUBLIC_BASE_URL}/?order_id={order_id}`,
        notify_url: `${PUBLIC_BASE_URL}/api/cashfree-webhook`
      }
    })
  });
  const cfData = await cfRes.json();
  if (!cfRes.ok) return res.status(400).json({ error: cfData.message || 'Cashfree order creation failed' });

  await saveOrder({
    id: orderId, status: 'PENDING', totalINR, items: normalizedItems,
    customer: { name, email, phone, address, city, pincode },
    trackingId: '', trackingUrl: '', createdAt: new Date().toISOString()
  });
  res.json({ orderId, paymentSessionId: cfData.payment_session_id, cashfreeMode: CASHFREE_ENV, totalINR });
}));

// Customer returns from Cashfree -> confirm with Cashfree directly
app.get('/api/verify-order/:orderId', asyncRoute(async (req, res) => {
  const orderId = String(req.params.orderId);
  if (!(await getOrder(orderId))) return res.status(404).json({ verified: false, error: 'Order not found' });
  const cfRes = await fetch(`${CASHFREE_BASE}/orders/${encodeURIComponent(orderId)}`, {
    headers: { 'x-api-version': '2023-08-01', 'x-client-id': CASHFREE_APP_ID, 'x-client-secret': CASHFREE_SECRET_KEY }
  });
  const cfData = await cfRes.json();
  if (!cfRes.ok) return res.status(400).json({ verified: false, error: cfData.message || 'Verification failed' });
  await applyCashfreeStatus(orderId, cfData.order_status);
  res.json({ verified: cfData.order_status === 'PAID', status: cfData.order_status, orderId });
}));

// Cashfree webhook: marks order PAID even if customer closes the tab
app.post('/api/cashfree-webhook', asyncRoute(async (req, res) => {
  const sig = req.headers['x-webhook-signature'];
  const ts = req.headers['x-webhook-timestamp'];
  if (!sig || !ts || !req.rawBody) return res.status(400).send('bad request');
  const expected = crypto.createHmac('sha256', CASHFREE_SECRET_KEY).update(ts + req.rawBody).digest('base64');
  if (!safeEqual(sig, expected)) return res.status(401).send('bad signature');

  const orderId = req.body?.data?.order?.order_id;
  const paymentStatus = req.body?.data?.payment?.payment_status;
  if (orderId && req.body?.type === 'PAYMENT_SUCCESS_WEBHOOK' && paymentStatus === 'SUCCESS') {
    await applyCashfreeStatus(orderId, 'PAID');
  }
  res.send('ok');
}));

// ---------- ADMIN ROUTES ----------
app.get('/api/admin/overview', requireAdmin, asyncRoute(async (req, res) => {
  const [settings, products, orderRows, notifRows] = await Promise.all([
    getSettings(),
    getProducts(),
    sb('GET', 'orders', { query: '?order=created_at.desc&limit=300' }),
    sb('GET', 'notifications', { query: '?order=created_at.desc&limit=50' })
  ]);
  const orders = orderRows.map(r => r.data);
  const notifications = notifRows.map(r => ({ id: r.id, ...r.data }));
  const revenueOrders = orders.filter(o => PAID_STATES.includes(o.status));
  res.json({
    settings, products, orders, notifications,
    unreadCount: notifications.filter(n => !n.read).length,
    stats: {
      totalOrders: revenueOrders.length,
      totalRevenueINR: revenueOrders.reduce((s, o) => s + (Number(o.totalINR) || 0), 0),
      productCount: products.length
    }
  });
}));

app.post('/api/admin/notifications/read', requireAdmin, asyncRoute(async (req, res) => {
  const rows = await sb('GET', 'notifications', { query: '?limit=50' });
  const updated = rows.map(r => ({ id: r.id, created_at: r.created_at, data: { ...r.data, read: true } }));
  if (updated.length) await upsert('notifications', updated);
  res.json({ ok: true, unreadCount: 0 });
}));

app.put('/api/admin/orders/:id/tracking', requireAdmin, asyncRoute(async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (!PAID_STATES.includes(order.status)) return res.status(400).json({ error: 'Order is not paid yet' });
  const trackingId = clean(req.body.trackingId, 80);
  const trackingUrl = String(req.body.trackingUrl || '').trim();
  if (!trackingId) return res.status(400).json({ error: 'Tracking ID is required' });
  if (!isSafeHttpUrl(trackingUrl)) return res.status(400).json({ error: 'Tracking URL must start with https:// or http://' });
  order.trackingId = trackingId;
  order.trackingUrl = trackingUrl;
  if (order.status !== 'DELIVERED') {
    order.status = 'SHIPPED';
    order.shippedAt = order.shippedAt || new Date().toISOString();
  }
  await saveOrder(order);
  res.json({ order });
}));

app.post('/api/admin/orders/:id/deliver', requireAdmin, asyncRoute(async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  order.status = 'DELIVERED';
  order.deliveredAt = new Date().toISOString();
  await saveOrder(order);
  res.json({ order });
}));

app.put('/api/admin/settings', requireAdmin, asyncRoute(async (req, res) => {
  const settings = await getSettings();
  const products = await getProducts();
  const { brandName, subWordmark, ctaText, heroSkyColor, carouselIds } = req.body;
  if (typeof brandName === 'string' && brandName.trim()) settings.brandName = brandName.trim();
  if (typeof subWordmark === 'string' && subWordmark.trim()) settings.subWordmark = subWordmark.trim();
  if (typeof ctaText === 'string' && ctaText.trim()) settings.ctaText = ctaText.trim();
  if (typeof heroSkyColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(heroSkyColor)) settings.heroSkyColor = heroSkyColor;
  if (Array.isArray(carouselIds)) settings.carouselIds = carouselIds.filter(id => products.some(p => p.id === id));
  await saveSettings(settings);
  res.json({ settings });
}));

app.put('/api/admin/music', requireAdmin, asyncRoute(async (req, res) => {
  const { musicEnabled, spotifyRawUrl } = req.body;
  const settings = await getSettings();
  if (typeof spotifyRawUrl === 'string' && spotifyRawUrl.trim() !== '') {
    const embed = parseSpotifyEmbed(spotifyRawUrl);
    if (!embed) return res.status(400).json({ error: 'Invalid Spotify track/album/playlist URL' });
    settings.spotifyRawUrl = spotifyRawUrl.trim();
    settings.spotifyEmbedUrl = embed;
  }
  if (typeof musicEnabled === 'boolean') settings.musicEnabled = musicEnabled && Boolean(settings.spotifyEmbedUrl);
  await saveSettings(settings);
  res.json({ settings });
}));

app.post('/api/admin/products', requireAdmin, asyncRoute(async (req, res) => {
  const { title, price, tag, image, stockStatus } = req.body;
  if (!title || !(Number(price) > 0) || !image) return res.status(400).json({ error: 'Title, price, and image required' });
  const id = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) + '-' + Date.now().toString(36).slice(-3);
  const newProd = {
    id, title: clean(title, 120), subtitle: '280 GSM Heavyweight Cotton', price: Number(price),
    category: ['all', 'men', 'women'], tag: clean(tag || 'New', 30),
    stockStatus: VALID_STOCK.has(stockStatus) ? stockStatus : 'IN_STOCK',
    image: String(image).trim(), cutout: String(image).trim(),
    description: 'Heavyweight oversized streetwear graphic tee.'
  };
  const first = await sb('GET', 'products', { query: '?select=position&order=position.asc&limit=1' });
  await saveProduct(newProd, (first[0]?.position ?? 0) - 1);
  res.status(201).json({ product: newProd });
}));

// Upload a photo (base64) -> Supabase Storage -> returns permanent public URL
app.post('/api/admin/upload', requireAdmin, asyncRoute(async (req, res) => {
  const { data, contentType } = req.body || {};
  const types = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
  const ext = types[contentType];
  if (!ext || typeof data !== 'string' || !data) return res.status(400).json({ error: 'Send a JPG, PNG or WebP photo.' });
  const buf = Buffer.from(data.replace(/^data:[^,]+,/, ''), 'base64');
  if (!buf.length || buf.length > 6 * 1024 * 1024) return res.status(400).json({ error: 'Photo must be under 6 MB.' });
  const name = `p_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
  const up = await fetch(`${SUPABASE_URL}/storage/v1/object/${IMAGE_BUCKET}/${name}`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': contentType, 'x-upsert': 'true' },
    body: buf
  });
  if (!up.ok) {
    console.error('Upload failed:', await up.text());
    return res.status(500).json({ error: 'Photo upload failed. Check Supabase storage.' });
  }
  res.json({ url: `${SUPABASE_URL}/storage/v1/object/public/${IMAGE_BUCKET}/${name}` });
}));

app.put('/api/admin/products/:id', requireAdmin, asyncRoute(async (req, res) => {
  const products = await getProducts();
  const prod = products.find(p => p.id === req.params.id);
  if (!prod) return res.status(404).json({ error: 'Product not found' });
  if (typeof req.body.price === 'number' && req.body.price > 0) prod.price = req.body.price;
  if (typeof req.body.title === 'string' && req.body.title.trim()) prod.title = clean(req.body.title, 120);
  if (typeof req.body.tag === 'string' && req.body.tag.trim()) prod.tag = clean(req.body.tag, 30);
  if (typeof req.body.description === 'string' && req.body.description.trim()) prod.description = clean(req.body.description, 600);
  if (VALID_STOCK.has(req.body.stockStatus)) prod.stockStatus = req.body.stockStatus;
  if (req.body.image !== undefined) {
    if (!isValidImageRef(req.body.image)) return res.status(400).json({ error: 'Invalid photo link' });
    prod.image = String(req.body.image).trim();
  }
  if (req.body.cutout !== undefined) {
    if (!isValidImageRef(req.body.cutout)) return res.status(400).json({ error: 'Invalid cutout link' });
    prod.cutout = String(req.body.cutout).trim();
  }
  await saveProduct(prod);
  res.json({ product: prod });
}));

app.delete('/api/admin/products/:id', requireAdmin, asyncRoute(async (req, res) => {
  await sb('DELETE', 'products', { query: `?id=eq.${encodeURIComponent(req.params.id)}` });
  const settings = await getSettings();
  if (Array.isArray(settings.carouselIds)) {
    settings.carouselIds = settings.carouselIds.filter(id => id !== req.params.id);
    await saveSettings(settings);
  }
  res.json({ ok: true });
}));

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));

ensureImageBucket().catch(err => console.error('Bucket check failed:', err.message));
seedIfEmpty()
  .catch(err => console.error('Seed check failed (is the Supabase SQL run?):', err.message))
  .finally(() => {
    app.listen(PORT, () => {
      console.log(`AESTOW Originals running on port ${PORT} | Cashfree: ${CASHFREE_ENV}`);
    });
  });
