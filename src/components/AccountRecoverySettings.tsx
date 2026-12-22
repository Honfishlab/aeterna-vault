import { useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { accountAction, accountActionMessage, needsPassword, passkeysSupported, registerPasskey } from '../lib/accountAccess';

interface Passkey { id: string; label: string; createdAt: string; lastUsedAt?: string; }
interface RecoveryContact { email: string; acceptedAt: string | null; }
const field = 'min-h-11 w-full rounded-xl border border-[#DFB260]/40 bg-[#120B21] px-3 text-sm text-[#FFF2A8]';

export function AccountRecoverySettings() {
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [supportsPasskey, setSupportsPasskey] = useState(false);
  const [contact, setContact] = useState<RecoveryContact | null>(null);
  const [contactAvailable, setContactAvailable] = useState(false);
  const [email, setEmail] = useState('');
  const [label, setLabel] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    const [passkeyResponse, contactResponse] = await Promise.all([fetch('/api/auth/passkeys'), fetch('/api/auth/recovery/contact')]);
    if (passkeyResponse.ok) {
      const result = await passkeyResponse.json();
      setPasskeys(result.passkeys);
      setSupportsPasskey(result.available && passkeysSupported());
    }
    if (contactResponse.ok) {
      const result = await contactResponse.json();
      setContact(result.contact);
      setContactAvailable(result.available);
    }
  }
  useEffect(() => { void load().catch(() => setMessage('Security settings could not be loaded.')); }, []);

  async function run(action: (password: string) => Promise<string>) {
    setMessage('');
    setBusy(true);
    try {
      setMessage(await action(password));
      setConfirmPassword(false);
      await load();
    } catch (error) {
      setConfirmPassword(needsPassword(error));
      setMessage(accountActionMessage(error));
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  return <section className="cosmic-card space-y-5 rounded-2xl p-5" aria-labelledby="vault-access-settings">
    <h2 id="vault-access-settings" className="flex items-center gap-2 font-cinzel text-lg text-[#FFF2A8]"><KeyRound size={20} aria-hidden="true" />Passkeys and recovery</h2>
    {message && <p role="status" className="text-sm text-[#FFF2A8]">{message}</p>}
    {confirmPassword && <label className="block max-w-sm text-sm">Confirm account password for the action you just chose
      <input type="password" autoComplete="current-password" className={field} value={password} onChange={event => setPassword(event.target.value)} />
    </label>}
    <div className="grid gap-5 lg:grid-cols-2">
      <div className="space-y-3">
        <h3 className="font-bold text-[#FFF2A8]">Sign in with a passkey</h3>
        <p className="text-sm text-[#D8CCE8]">Use your device lock to sign in. You can add a second device as a backup.</p>
        {passkeys.map(passkey => <div key={passkey.id} className="flex items-center justify-between gap-3 rounded-lg bg-[#120B21] p-3 text-sm">
          <span>{passkey.label}</span><button className="text-rose-200 underline" type="button" disabled={busy} onClick={() => void run(async secret => {
            await accountAction('/api/auth/passkey/remove', { id: passkey.id, password: secret });
            return 'Passkey removed.';
          })}>Remove</button>
        </div>)}
        {supportsPasskey && <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault();
          void run(async secret => { await registerPasskey(label, secret); setLabel(''); return 'Passkey added.'; });
        }}>
          <label className="flex-1 text-sm">Passkey label<input className={field} value={label} onChange={event => setLabel(event.target.value)} placeholder="This device" maxLength={80} /></label>
          <button className="gold-filled-btn min-h-11 px-3 text-sm disabled:opacity-50" disabled={busy}>Add passkey</button>
        </form>}
      </div>
      <div className="space-y-3">
        <h3 className="font-bold text-[#FFF2A8]">Trusted recovery contact</h3>
        <p className="text-sm text-[#D8CCE8]">Choose someone to approve a recovery if you lose access. They can’t see your files.</p>
        {contact && <div className="flex items-center justify-between gap-2 rounded-lg bg-[#120B21] p-3 text-sm">
          <span className="break-all">{contact.email}<span className="block text-xs text-[#D8CCE8]">{contact.acceptedAt ? 'Accepted' : 'Invitation pending'}</span></span>
          <button type="button" className="text-rose-200 underline" disabled={busy} onClick={() => void run(async secret => (await accountAction<{ message: string }>('/api/auth/recovery/remove-contact', { password: secret })).message)}>Remove</button>
        </div>}
        {contactAvailable && !contact?.acceptedAt && <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault();
          void run(async secret => { const result = await accountAction<{ message: string }>('/api/auth/recovery/contact', { email, password: secret }); setEmail(''); return result.message; });
        }}>
          <label className="flex-1 text-sm">Contact email<input type="email" required autoComplete="off" className={field} value={email} onChange={event => setEmail(event.target.value)} /></label>
          <button className="gold-filled-btn min-h-11 px-3 text-sm disabled:opacity-50" disabled={busy}>Send invitation</button>
        </form>}
        {!contactAvailable && <p className="text-sm text-[#D8CCE8]">Email invitations are currently unavailable.</p>}
      </div>
    </div>
    <a href="/recover" className="inline-block text-sm text-[#F5D77F] underline">Recover my vault</a>
  </section>;
}
