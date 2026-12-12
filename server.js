// HaYAT backend: real Pi login, user payments (U2A), admin-only payouts (A2U).
// Run: npm install && node server.js   (Node 18+, PostgreSQL with hayat_schema.sql + payouts.sql)
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import PiNetwork from 'pi-backend';

const { PI_API_KEY, PI_WALLET_SEED, JWT_SECRET, DATABASE_URL, ADMIN_PI_UIDS = '', MAX_PAYOUT = '50' } = process.env;
const PI = 'https://api.minepi.com/v2';
const admins = new Set(ADMIN_PI_UIDS.split(',').map(s => s.trim()).filter(Boolean));
const db = new pg.Pool({ connectionString: DATABASE_URL });
// App wallet: its seed exists ONLY here, in server memory. Never in the DB, client, logs or git.
const appWallet = new PiNetwork(PI_API_KEY, PI_WALLET_SEED);

const app = express();
app.use(express.json());
app.use(cookieParser());

const keyHeaders = { Authorization: `Key ${PI_API_KEY}`, 'Content-Type': 'application/json' };
const piPost = (path, body = {}) => fetch(PI + path, { method: 'POST', headers: keyHeaders, body: JSON.stringify(body) });
async function getPayment(id) {
  const r = await fetch(`${PI}/payments/${id}`, { headers: keyHeaders });
  if (!r.ok) throw new Error('Pi payment lookup failed');
  return r.json();
}

// ---------- Auth ----------
const auth = (req, res, next) => {
  try { req.u = jwt.verify(req.cookies.s, JWT_SECRET); next(); }
  catch { res.status(401).json({ error: 'login required' }); }
};
const adminOnly = (req, res, next) => (req.u.role === 'admin' ? next() : res.status(403).json({ error: 'admin only' }));

// The client sends the accessToken from Pi.authenticate(); Pi itself tells us who the user is.
app.post('/api/auth/signin', async (req, res) => {
  const r = await fetch(`${PI}/me`, { headers: { Authorization: `Bearer ${req.body.accessToken}` } });
  if (!r.ok) return res.status(401).json({ error: 'invalid Pi token' });
  const me = await r.json(); // { uid, username }
  const role = admins.has(me.uid) ? 'admin' : 'customer'; // admin = listed in env, not self-declared
  const { rows: [u] } = await db.query(
    `INSERT INTO users(pi_uid, pi_username, role) VALUES($1,$2,$3)
     ON CONFLICT (pi_uid) DO UPDATE SET pi_username = EXCLUDED.pi_username
     RETURNING id, pi_username, role, loyalty_pts`, [me.uid, me.username, role]);
  const token = jwt.sign({ id: u.id, role: u.role === 'admin' ? 'admin' : u.role }, JWT_SECRET, { expiresIn: u.role === 'admin' ? '8h' : '7d' });
  // Pi apps can run inside an iframe, so the cookie must be SameSite=None + Secure (HTTPS only).
  res.cookie('s', token, { httpOnly: true, secure: true, sameSite: 'none' });
  res.json({ username: u.pi_username, role: u.role, points: u.loyalty_pts });
});

// ---------- Orders: the server decides the price, never the client ----------
app.post('/api/orders', auth, async (req, res) => {
  const items = (req.body.items || []).filter(i => i.qty > 0);
  if (!items.length) return res.status(400).json({ error: 'empty order' });
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const { rows: [o] } = await c.query('INSERT INTO orders(customer_id,total_pi) VALUES($1,0) RETURNING id', [req.u.id]);
    for (const i of items) {
      const { rows: [p] } = await c.query('SELECT id, merchant_id, price_pi, stock FROM products WHERE id=$1 AND is_active', [i.productId]);
      if (!p || p.stock < i.qty) throw new Error('product unavailable');
      await c.query('INSERT INTO order_items(order_id,product_id,merchant_id,qty,unit_pi) VALUES($1,$2,$3,$4,$5)', [o.id, p.id, p.merchant_id, i.qty, p.price_pi]);
    }
    const { rows: [t] } = await c.query(
      'UPDATE orders SET total_pi=(SELECT SUM(qty*unit_pi) FROM order_items WHERE order_id=$1) WHERE id=$1 RETURNING total_pi', [o.id]);
    await c.query('COMMIT');
    res.json({ orderId: o.id, amount: Number(t.total_pi), memo: 'HaYAT order' });
  } catch (e) { await c.query('ROLLBACK'); res.status(400).json({ error: e.message }); }
  finally { c.release(); }
});

// ---------- User-to-App payment: approve, then complete ----------
app.post('/api/payments/approve', auth, async (req, res) => {
  try {
    const { paymentId } = req.body;
    const p = await getPayment(paymentId);
    const { rows: [o] } = await db.query(
      `SELECT o.id, o.total_pi, u.pi_uid FROM orders o JOIN users u ON u.id=o.customer_id
       WHERE o.id=$1 AND o.customer_id=$2 AND o.state='pending_payment'`, [p.metadata?.orderId, req.u.id]);
    // Pay-to-the-right-order checks: same user, same amount.
    if (!o || p.user_uid !== o.pi_uid || Number(p.amount) !== Number(o.total_pi))
      return res.status(400).json({ error: 'payment does not match order' });
    await db.query(`INSERT INTO payments(order_id,pi_payment_id,amount_pi,state) VALUES($1,$2,$3,'approved')
                    ON CONFLICT (pi_payment_id) DO NOTHING`, [o.id, paymentId, o.total_pi]);
    const r = await piPost(`/payments/${paymentId}/approve`);
    res.status(r.ok ? 200 : 502).json({ ok: r.ok });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Idempotent: safe to call twice for the same payment.
async function finish(paymentId, txid) {
  const p = await getPayment(paymentId);
  if (p.transaction?.txid !== txid) throw new Error('txid mismatch');
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const { rows: [pay] } = await c.query(
      `UPDATE payments SET state='completed', txid=$2, completed_at=now()
       WHERE pi_payment_id=$1 AND state='approved' RETURNING order_id`, [paymentId, txid]);
    if (pay) { // first completion only
      const { rows: items } = await c.query('SELECT product_id, qty FROM order_items WHERE order_id=$1', [pay.order_id]);
      for (const i of items) { // TODO production: reserve stock at order creation to avoid paid-but-out-of-stock
        const r = await c.query('UPDATE products SET stock=stock-$2 WHERE id=$1 AND stock>=$2', [i.product_id, i.qty]);
        if (!r.rowCount) throw new Error('stock changed');
      }
      const { rows: [o] } = await c.query(
        `UPDATE orders SET state='received', points_earned=floor(total_pi*10) WHERE id=$1 RETURNING customer_id, points_earned`, [pay.order_id]);
      await c.query('UPDATE users SET loyalty_pts=loyalty_pts+$2 WHERE id=$1', [o.customer_id, o.points_earned]);
      await c.query(`INSERT INTO loyalty_ledger(user_id,delta,reason,order_id) VALUES($1,$2,'purchase',$3)`, [o.customer_id, o.points_earned, pay.order_id]);
    }
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
  return (await piPost(`/payments/${paymentId}/complete`, { txid })).ok;
}

app.post('/api/payments/complete', auth, async (req, res) => {
  try { res.json({ ok: await finish(req.body.paymentId, req.body.txid) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// A payment the user started earlier but never finished (app closed, network drop...).
app.post('/api/payments/incomplete', auth, async (req, res) => {
  try {
    const id = req.body.payment?.identifier;
    const p = await getPayment(id);
    if (p.transaction?.txid) return res.json({ ok: await finish(id, p.transaction.txid) });
    await piPost(`/payments/${id}/cancel`);
    await db.query(`UPDATE payments SET state='cancelled' WHERE pi_payment_id=$1 AND state<>'completed'`, [id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/payments/cancel', auth, async (req, res) => {
  await db.query(`UPDATE payments SET state='cancelled' WHERE pi_payment_id=$1 AND state<>'completed'`, [req.body.paymentId]);
  res.json({ ok: true });
});

// ---------- App-to-User payout from the admin-controlled app wallet ----------
// Refunds and merchant earnings. Admin only, capped, and every step is written to the DB
// BEFORE the next one so a crash can never cause a double payment.
app.post('/api/admin/payouts', auth, adminOnly, async (req, res) => {
  const { userId, amount, reason, orderId } = req.body;
  if (!(amount > 0) || amount > Number(MAX_PAYOUT)) return res.status(400).json({ error: `amount must be 0 < x <= ${MAX_PAYOUT}` });
  const { rows: [u] } = await db.query('SELECT pi_uid FROM users WHERE id=$1', [userId]);
  if (!u) return res.status(404).json({ error: 'user not found' });
  const { rows: [po] } = await db.query(
    `INSERT INTO payouts(user_id,order_id,amount_pi,reason,requested_by) VALUES($1,$2,$3,$4,$5) RETURNING id`,
    [userId, orderId || null, amount, reason, req.u.id]);
  try {
    const paymentId = await appWallet.createPayment({ amount, memo: reason.slice(0, 100), metadata: { payoutId: po.id }, uid: u.pi_uid });
    await db.query(`UPDATE payouts SET pi_payment_id=$2 WHERE id=$1`, [po.id, paymentId]);
    const txid = await appWallet.submitPayment(paymentId);
    await db.query(`UPDATE payouts SET txid=$2, state='submitted' WHERE id=$1`, [po.id, txid]);
    await appWallet.completePayment(paymentId, txid);
    await db.query(`UPDATE payouts SET state='completed' WHERE id=$1`, [po.id]);
    await db.query(`INSERT INTO audit_log(actor_id,action,entity,entity_id) VALUES($1,'payout.send','payout',$2)`, [req.u.id, po.id]);
    res.json({ ok: true, payoutId: po.id, txid });
  } catch (e) {
    await db.query(`UPDATE payouts SET state='failed' WHERE id=$1 AND state<>'completed'`, [po.id]);
    res.status(502).json({ error: e.message, payoutId: po.id });
  }
});

app.listen(process.env.PORT || 3000, () => console.log('HaYAT API up'));
