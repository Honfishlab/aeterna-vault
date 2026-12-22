import { randomBytes } from 'node:crypto';
import { authenticatedUser, canManageCredentials, hashPassword, normalizeEmail, validEmail, validPassword } from './auth';
import { execute, query } from './db';
import { rateLimit, sendAccountEmail, tokenHash } from './security';
import { isVaultOrigin, securityJson, vaultOrigin } from './vaultSecurityHttp';

type RecoveryBody = { email?: unknown; password?: unknown; token?: unknown };
const randomToken = () => randomBytes(32).toString('base64url');
const tokenFrom = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
const link = (origin: string, kind: string, token: string) => `${origin}/recover#${kind}=${token}`;
const emailReady = () => Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
const secureAccountNotice = (userId: string, event: string) => execute(
  "INSERT INTO audit_events(user_id,event_type,entity_type) VALUES($1,$2,'user')", [userId, event]);

async function deliver(email: string, subject: string, message: string) {
  return sendAccountEmail(email, subject, message).catch(() => false);
}

export async function recoveryContact(request: Request) {
  const user = await authenticatedUser(request);
  if (!user) return securityJson({ error: 'Sign in to manage your recovery contact.' }, 401);
  const [contact] = await query(`SELECT email,accepted_at AS "acceptedAt",invitation_expires_at AS "expiresAt"
    FROM vault_recovery_contacts WHERE user_id=$1`, [user.id]);
  return securityJson({ contact: contact || null, available: emailReady() && Boolean(vaultOrigin(request)) });
}

async function requestRecovery(body: RecoveryBody, origin: string) {
  if (!emailReady()) return securityJson({ error: 'Recovery email is temporarily unavailable. You can still sign in with a saved passkey.' }, 503);
  const email = normalizeEmail(typeof body.email === 'string' ? body.email : '');
  if (!validEmail(email)) return securityJson({ error: 'Enter the email address for your vault.' }, 400);
  const [account] = await query<{ id: string; contact_email: string | null }>(`SELECT u.id,c.email AS contact_email
    FROM users u LEFT JOIN vault_recovery_contacts c ON c.user_id=u.id AND c.accepted_at IS NOT NULL
    WHERE u.email=$1 AND u.status='active'`, [email]);
  const indeterminate = securityJson({ message: 'If that account exists, check its inbox for next steps. A trusted contact may also need to approve the request.' });
  if (!account) return indeterminate;
  const ownerToken = randomToken();
  const contactToken = account.contact_email ? randomToken() : null;
  const inserted = await query(`INSERT INTO vault_recovery_requests (user_id,owner_token_hash,contact_token_hash,expires_at)
    VALUES($1,$2,$3,now()+interval '1 hour') ON CONFLICT(user_id) DO UPDATE SET owner_token_hash=EXCLUDED.owner_token_hash,
      contact_token_hash=EXCLUDED.contact_token_hash,contact_approved_at=NULL,expires_at=EXCLUDED.expires_at
      WHERE vault_recovery_requests.expires_at < now()+interval '50 minutes' RETURNING user_id`,
    [account.id, await tokenHash(ownerToken), contactToken ? await tokenHash(contactToken) : null]);
  if (!inserted.length) return indeterminate;
  const ownerSent = await deliver(email, 'Aeterna Vault recovery request', `Open this link to recover your vault within one hour: ${link(origin, 'vault', ownerToken)}\nIf you did not request this, you can ignore the link.`);
  const contactSent = !contactToken || await deliver(account.contact_email!, 'Aeterna Vault recovery approval',
    `The vault owner who named you as a trusted recovery contact requested help. Confirm with them first, then open ${link(origin, 'approve', contactToken)} to approve. This grants you no access to their files.`);
  if (!ownerSent || !contactSent) await secureAccountNotice(account.id, 'account.recovery_email_delivery_failed');
  else await secureAccountNotice(account.id, 'account.recovery_requested');
  return indeterminate;
}

async function finishRecovery(body: RecoveryBody) {
  const token = tokenFrom(body.token);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!token) return securityJson({ error: 'That recovery link is invalid or expired.' }, 400);
  if (!validPassword(password)) return securityJson({ error: 'Choose a password of at least 12 characters.' }, 400);
  const hash = await tokenHash(token);
  const [pending] = await query<{ waiting: boolean; stale: boolean }>(`SELECT r.contact_token_hash IS NOT NULL AND r.contact_approved_at IS NULL AS waiting,
      r.contact_token_hash IS NULL AND c.accepted_at IS NOT NULL AS stale
    FROM vault_recovery_requests r JOIN users u ON u.id=r.user_id LEFT JOIN vault_recovery_contacts c ON c.user_id=u.id
    WHERE r.owner_token_hash=$1 AND r.expires_at>now() AND u.status='active'`, [hash]);
  if (pending?.stale) return securityJson({ error: 'Your recovery settings changed. Request a new link.' }, 409);
  if (pending?.waiting) return securityJson({ error: 'Your trusted contact still needs to approve this request. Try this link again after they approve.' }, 409);
  if (!pending) return securityJson({ error: 'That recovery link is invalid or expired.' }, 400);
  const [owner] = await query<{ id: string; email: string }>(`WITH used AS (
    DELETE FROM vault_recovery_requests r USING users u WHERE r.owner_token_hash=$1 AND r.expires_at>now() AND r.user_id=u.id AND u.status='active'
      AND (r.contact_approved_at IS NOT NULL OR (r.contact_token_hash IS NULL AND NOT EXISTS (
        SELECT 1 FROM vault_recovery_contacts c WHERE c.user_id=r.user_id AND c.accepted_at IS NOT NULL))) RETURNING r.user_id
   ), changed AS (
    UPDATE users u SET password_hash=$2, updated_at=now(),email_verified_at=COALESCE(email_verified_at,now())
      FROM used WHERE u.id=used.user_id RETURNING u.id,u.email
   ), revoked AS (
    DELETE FROM sessions WHERE user_id IN (SELECT id FROM changed)
   ), old_tokens AS (
    DELETE FROM account_tokens WHERE purpose='reset_password' AND user_id IN (SELECT id FROM changed)
   ) SELECT id,email FROM changed`, [hash, await hashPassword(password)]);
  if (!owner) return securityJson({ error: 'That recovery link is invalid or expired.' }, 400);
  await secureAccountNotice(owner.id, 'account.recovery_completed');
  await deliver(owner.email, 'Your Aeterna Vault access was recovered', 'Your Aeterna Vault password changed through account recovery. Other browser sessions were signed out. If this was unexpected, secure your email account and contact Aeterna.');
  return securityJson({ message: 'Your vault password was reset. Sign in to open your vault.' }, 200, ['aeterna_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0']);
}

export async function recoveryPost(route: string, request: Request, body: RecoveryBody) {
  const origin = vaultOrigin(request);
  if (!origin || !isVaultOrigin(request)) return securityJson({ error: 'Use the Aeterna Vault website to continue.' }, 403);
  if (!(await rateLimit(request, `vault-recovery-${route}`, route.endsWith('/request') || route === 'auth/request-reset' ? 5 : 12, 15))) {
    return securityJson({ error: 'Too many attempts. Try again later.' }, 429);
  }
  if (route === 'auth/recovery/request' || route === 'auth/request-reset') return requestRecovery(body, origin);
  if (route === 'auth/recovery/complete') return finishRecovery(body);

  if (route === 'auth/recovery/accept-contact' || route === 'auth/recovery/approve') {
    const token = tokenFrom(body.token);
    if (!token) return securityJson({ error: 'This link is invalid or expired.' }, 400);
    const hash = await tokenHash(token);
    const accepting = route === 'auth/recovery/accept-contact';
    const row = accepting ? (await query<{ user_id: string }>(`WITH accepted AS (
      UPDATE vault_recovery_contacts c SET accepted_at=now() FROM users u
        WHERE c.invitation_hash=$1 AND c.accepted_at IS NULL AND c.invitation_expires_at>now() AND u.id=c.user_id AND u.status='active'
        RETURNING c.user_id
    ), previous_requests AS (
      DELETE FROM vault_recovery_requests WHERE user_id IN (SELECT user_id FROM accepted)
    ), previous_tokens AS (
      DELETE FROM account_tokens WHERE purpose='reset_password' AND user_id IN (SELECT user_id FROM accepted)
    ) SELECT user_id FROM accepted`, [hash]))[0] : (await query<{ user_id: string }>(`UPDATE vault_recovery_requests r
      SET contact_approved_at=now() FROM vault_recovery_contacts c JOIN users u ON u.id=c.user_id
      WHERE r.contact_token_hash=$1 AND r.contact_approved_at IS NULL AND r.expires_at>now() AND c.user_id=r.user_id
        AND c.accepted_at IS NOT NULL AND u.status='active' RETURNING r.user_id`, [hash]))[0];
    if (!row) return securityJson({ error: 'This link has expired or was already used.' }, 400);
    await secureAccountNotice(row.user_id, accepting ? 'account.recovery_contact_accepted' : 'account.recovery_approved');
    return securityJson({ message: accepting ? 'You are now a trusted recovery contact.' : 'Recovery approved. The vault owner can finish using their own email link.' });
  }

  if (route !== 'auth/recovery/contact' && route !== 'auth/recovery/remove-contact') return securityJson({ error: 'This recovery action is unavailable.' }, 404);
  const user = await authenticatedUser(request);
  if (!user) return securityJson({ error: 'Sign in to manage your recovery contact.' }, 401);
  if (!(await canManageCredentials(request, user.id, body.password))) {
    return securityJson({ error: 'Confirm your account password or sign in again to change recovery settings.', code: 'reauthenticate' }, 403);
  }
  if (route === 'auth/recovery/remove-contact') {
    await execute(`WITH removed AS (DELETE FROM vault_recovery_contacts WHERE user_id=$1 RETURNING user_id)
      DELETE FROM vault_recovery_requests WHERE user_id IN (SELECT user_id FROM removed)`, [user.id]);
    await secureAccountNotice(user.id, 'account.recovery_contact_removed');
    await deliver(user.email, 'Your Aeterna recovery contact was removed', 'A recovery contact was removed from your vault. If this was unexpected, review your vault security.');
    return securityJson({ message: 'Recovery contact removed.' });
  }
  if (!emailReady()) return securityJson({ error: 'Recovery email is temporarily unavailable.' }, 503);
  const email = normalizeEmail(typeof body.email === 'string' ? body.email : '');
  if (!validEmail(email) || email === user.email) return securityJson({ error: 'Enter a different email address for someone you trust.' }, 400);
  const [verifiedOwner] = await query('SELECT id FROM users WHERE id=$1 AND email_verified_at IS NOT NULL', [user.id]);
  if (!verifiedOwner) return securityJson({ error: 'Verify your account email in Settings before adding a recovery contact.' }, 403);
  const invitation = randomToken();
  const hash = await tokenHash(invitation);
  const [contact] = await query(`INSERT INTO vault_recovery_contacts (user_id,email,invitation_hash,invitation_expires_at)
    VALUES($1,$2,$3,now()+interval '24 hours') ON CONFLICT(user_id) DO UPDATE SET email=EXCLUDED.email,
      invitation_hash=EXCLUDED.invitation_hash,invitation_expires_at=EXCLUDED.invitation_expires_at
      WHERE vault_recovery_contacts.accepted_at IS NULL RETURNING user_id`, [user.id, email, hash]);
  if (!contact) return securityJson({ error: 'Remove your current recovery contact before inviting someone else.' }, 409);
  if (!(await deliver(email, 'Invitation to be an Aeterna recovery contact',
    `A vault owner has asked you to help if they lose access. Confirm with them and accept at ${link(origin, 'contact', invitation)}. You will not be able to view their files.`))) {
    await execute('DELETE FROM vault_recovery_contacts WHERE user_id=$1 AND invitation_hash=$2 AND accepted_at IS NULL', [user.id, hash]);
    return securityJson({ error: 'The invitation could not be sent. Try again.' }, 502);
  }
  await secureAccountNotice(user.id, 'account.recovery_contact_invited');
  return securityJson({ message: 'Invitation sent. Your recovery contact must accept it.' });
}
