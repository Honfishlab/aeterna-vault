import { authenticatedUser } from './auth';
import { query } from './db';

const packages = ['keepsake', 'family', 'legacy', 'care', 'documents'];
const transitions: Record<string, string[]> = {
  requested: ['quoted', 'closed'], quoted: ['quoted', 'paid', 'closed'], paid: ['organizing', 'closed'],
  organizing: ['review', 'closed'], review: ['organizing', 'delivered', 'closed'], delivered: [], closed: []
};
const columns = 'id, package, status, quote_cents AS "quoteCents", checkout_url AS "checkoutUrl", updated_at AS "updatedAt"';
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export async function archivistOrders(request: Request, body?: Record<string, unknown>) {
  try {
    const user = await authenticatedUser(request);
    if (!user) return json({ error: 'Sign in to access service orders.' }, 401);
    const [account] = await query<{ email: string; verified: boolean }>('SELECT email, email_verified_at IS NOT NULL AS verified FROM users WHERE id=$1', [user.id]);
    const staff = Boolean(account?.verified && process.env.ARCHIVIST_STAFF_EMAILS?.split(',').some(email => email.trim().toLowerCase() === account.email.toLowerCase()));
    if (!body) {
      const orders = await query(`SELECT ${columns} FROM archivist_orders WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 100`, [user.id]);
      const queue = staff ? await query(`SELECT ${columns}, (SELECT email FROM users WHERE id=archivist_orders.user_id) AS "customerEmail" FROM archivist_orders ORDER BY updated_at DESC LIMIT 100`) : undefined;
      return json({ orders, queue, staff });
    }
    if (body.action === 'request' && typeof body.package === 'string' && packages.includes(body.package)) {
      await query("INSERT INTO archivist_orders (id,user_id,package) VALUES ($1,$2,$3) ON CONFLICT (user_id,package) WHERE status NOT IN ('delivered','closed') DO NOTHING", [crypto.randomUUID(), user.id, body.package]);
      return json({ ok: true }, 201);
    }
    if (body.action !== 'update' || !staff) return json({ error: 'Staff access required.' }, 403);
    const { id, from, status, quoteCents, checkoutUrl } = body;
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof from !== 'string' || typeof status !== 'string' || !Object.hasOwn(transitions, from) || !transitions[from].includes(status)) return json({ error: 'Choose a valid order update.' }, 400);
    let checkout = null;
    if (status === 'quoted') {
      if (typeof quoteCents !== 'number' || !Number.isInteger(quoteCents) || quoteCents < 100 || quoteCents > 10_000_000) return json({ error: 'Enter a USD quote between $1 and $100,000.' }, 400);
      if (checkoutUrl) {
        try {
          if (typeof checkoutUrl !== 'string' || checkoutUrl.length > 500) throw new Error();
          const url = new URL(checkoutUrl);
          if (url.origin !== 'https://buy.stripe.com' || url.username || url.password) throw new Error();
          checkout = url.href;
        } catch { return json({ error: 'Use a valid Stripe Payment Link.' }, 400); }
      }
    }
    const rows = await query(`UPDATE archivist_orders SET status=$2, updated_at=now(), quote_cents=CASE WHEN $2='quoted' THEN $4 ELSE quote_cents END, checkout_url=CASE WHEN $2='quoted' THEN $5 ELSE NULL END WHERE id=$1 AND status=$3 RETURNING ${columns}`, [id, status, from, status === 'quoted' ? quoteCents : null, checkout]);
    return rows.length ? json({ ok: true }) : json({ error: 'The order changed. Refresh and try again.' }, 409);
  } catch {
    return json({ error: 'Service orders are temporarily unavailable.' }, 503);
  }
}
