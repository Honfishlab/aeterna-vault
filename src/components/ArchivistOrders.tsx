import { useCallback, useEffect, useState } from 'react';

const packages = {
  keepsake: 'Keepsake · one collection and recovery kit', family: 'Family Archive · organize a larger library',
  legacy: 'Legacy · assisted family history', care: 'Annual Care · archive check and new additions', documents: 'Family Emergency Binder · organize household records'
};
const next: Record<string, string[]> = {
  requested: ['quoted', 'closed'], quoted: ['quoted', 'paid', 'closed'], paid: ['organizing', 'closed'],
  organizing: ['review', 'closed'], review: ['organizing', 'delivered', 'closed']
};
const button = 'rounded-xl border border-[#DFB260]/40 px-4 py-2 text-[#FFF2A8] hover:bg-[#DFB260]/15 disabled:opacity-50';
const input = 'rounded-xl border border-[#DFB260]/30 bg-[#120B21] p-2 text-[#FFF2A8]';
interface Order { id: string; package: keyof typeof packages; status: string; quoteCents?: number; checkoutUrl?: string; customerEmail?: string; }

export function ArchivistOrders({ signedIn, onSignIn }: { signedIn: boolean; onSignIn: () => void }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [queue, setQueue] = useState<Order[] | null>(null);
  const [tier, setTier] = useState('documents');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);

  const refresh = useCallback(async () => {
    const response = await fetch('/api/archivist/orders');
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    setOrders(result.orders);
    setQueue(result.staff ? result.queue : null);
  }, []);

  useEffect(() => {
    if (signedIn) refresh().catch(reason => setError(reason.message));
    else { setOrders([]); setQueue(null); setError(''); }
  }, [refresh, signedIn]);

  async function send(body: object) {
    setWorking(true);
    setError('');
    try {
      const response = await fetch('/api/archivist/orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      await refresh();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to save your order.'); }
    finally { setWorking(false); }
  }

  return <section className="cosmic-card space-y-4 rounded-3xl p-6">
    <h2 className="text-2xl font-bold text-[#FFF2A8]">Get help from an archivist</h2>
    <p className="text-sm text-[#D8CCE8]">Request a quote for help organizing, delivering, or maintaining a collection. A quote request includes your service choice and account, with no files or recovery keys.</p>
    {signedIn ? <>
      <div className="flex flex-wrap items-end gap-3"><label className="grid gap-1 text-sm">Service<select className={input} value={tier} onChange={event => setTier(event.target.value)}>{Object.entries(packages).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><button className={button} disabled={working} onClick={() => send({ action: 'request', package: tier })}>Request quote</button><button className={button} disabled={working} onClick={() => refresh().catch(reason => setError(reason.message))}>Refresh orders</button></div>
      {!!orders.length && <ul className="space-y-3">{orders.map(order => <li key={order.id} className="rounded-xl border border-[#DFB260]/25 p-3"><p className="font-semibold">{packages[order.package]}</p><p className="capitalize">{order.status}{order.quoteCents ? ` · $${(order.quoteCents / 100).toFixed(2)} USD` : ''}</p>{order.status === 'quoted' && order.checkoutUrl && <a href={order.checkoutUrl} className="mt-1 inline-block text-[#FFF2A8] underline" target="_blank" rel="noreferrer">Open secure checkout</a>}</li>)}</ul>}
    </> : <button className={button} onClick={onSignIn}>Sign in to request a quote</button>}
    {queue && <div className="space-y-4 border-t border-[#DFB260]/25 pt-4"><h3 className="text-xl font-bold text-[#FFF2A8]">Staff order queue</h3>{queue.map(order => <form key={`${order.id}-${order.status}`} className="space-y-2 rounded-xl border border-[#DFB260]/25 p-4" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const price = String(values.get('price') || '');
      void send({ action: 'update', id: order.id, from: order.status, status: values.get('status'), quoteCents: Math.round(Number(price) * 100), checkoutUrl: values.get('checkout') });
    }}><p className="text-sm">{packages[order.package]} · {order.status} · {order.id}</p><p className="text-sm">{order.customerEmail}</p>{next[order.status] && <div className="flex flex-wrap items-end gap-3"><label className="grid gap-1 text-sm">Move to<select name="status" className={input}>{next[order.status].map(status => <option key={status}>{status}</option>)}</select></label>{next[order.status].includes('quoted') && <><label className="grid gap-1 text-sm">Quote (USD)<input defaultValue={order.quoteCents ? (order.quoteCents / 100).toFixed(2) : ''} className={input} name="price" type="number" min="1" step="0.01" /></label><label className="grid gap-1 text-sm">Stripe Payment Link<input className={input} name="checkout" type="url" defaultValue={order.checkoutUrl} /></label></>}<button className={button} disabled={working}>Save order update</button></div>}</form>)}</div>}
    {error && <p role="alert" className="text-rose-200">{error}</p>}
  </section>;
}
