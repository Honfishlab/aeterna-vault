import { randomBytes } from 'node:crypto';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON, WebAuthnCredential } from '@simplewebauthn/server';
import { authenticatedUser, canManageCredentials, createSession, toAuthUser, type AuthUser } from './auth';
import { execute, query } from './db';
import { rateLimit, tokenHash } from './security';
import { isVaultOrigin, securityJson, vaultOrigin } from './vaultSecurityHttp';

const cookieName = 'aeterna_passkey_challenge';
const challengePath = '/api/auth/passkey';
type Operation = 'register' | 'sign_in';
type CredentialRow = {
  id: string; user_id: string; public_key: Buffer; counter: number | string;
  transports: WebAuthnCredential['transports'];
};

function cookie(value: string, maxAge = 300) {
  return `${cookieName}=${value}; Path=${challengePath}; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

async function challengeCookie(operation: Operation, challenge: string, userId: string | null) {
  const token = randomBytes(32).toString('base64url');
  await execute('DELETE FROM passkey_challenges WHERE expires_at<=now()');
  await execute(`INSERT INTO passkey_challenges (token_hash,operation,user_id,challenge,expires_at)
    VALUES($1,$2,$3,$4,now()+interval '5 minutes')`, [await tokenHash(token), operation, userId, challenge]);
  return cookie(token);
}

async function consumeChallenge(request: Request, operation: Operation, userId: string | null) {
  const token = (request.headers.get('cookie') || '').split(';').map(value => value.trim())
    .find(value => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [row] = await query<{ challenge: string }>(`DELETE FROM passkey_challenges
    WHERE token_hash=$1 AND operation=$2 AND user_id IS NOT DISTINCT FROM $3::text AND expires_at>now() RETURNING challenge`, [await tokenHash(token), operation, userId]);
  return row?.challenge || null;
}

function failedSignIn() {
  return securityJson({ error: 'This passkey could not sign you in. Try again or open Recover my vault.' }, 401, [cookie('', 0)]);
}

export async function listPasskeys(request: Request) {
  const user = await authenticatedUser(request);
  if (!user) return securityJson({ error: 'Sign in to manage your passkeys.' }, 401);
  const passkeys = await query(`SELECT id,label,created_at AS "createdAt",last_used_at AS "lastUsedAt"
    FROM account_passkeys WHERE user_id=$1 ORDER BY created_at DESC`, [user.id]);
  return securityJson({ passkeys, available: Boolean(vaultOrigin(request)) });
}

export async function passkeyPost(route: string, request: Request, body: { password?: unknown; response?: unknown; id?: unknown; label?: unknown }) {
  const origin = vaultOrigin(request);
  if (!origin || !isVaultOrigin(request)) return securityJson({ error: 'Use the Aeterna Vault website to continue.' }, 403);
  if (!(await rateLimit(request, `passkey-${route}`, 30, 10))) return securityJson({ error: 'Too many attempts. Try again later.' }, 429);
  const rpID = new URL(origin).hostname;

  if (route === 'auth/passkey/sign-in/options') {
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
    return securityJson({ options }, 200, [await challengeCookie('sign_in', options.challenge, null)]);
  }
  if (route === 'auth/passkey/sign-in/complete') {
    const challenge = await consumeChallenge(request, 'sign_in', null);
    const response = body.response as AuthenticationResponseJSON | undefined;
    if (!challenge || typeof response?.id !== 'string' || response.id.length > 1024) return failedSignIn();
    const [saved] = await query<CredentialRow>(`SELECT p.id,p.user_id,p.public_key,p.counter,p.transports
      FROM account_passkeys p JOIN users u ON u.id=p.user_id WHERE p.id=$1 AND u.status='active'`, [response.id]);
    if (!saved || response.response?.userHandle !== Buffer.from(saved.user_id).toString('base64url')) return failedSignIn();
    let verified;
    try {
      verified = await verifyAuthenticationResponse({ response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID,
        requireUserVerification: true, credential: { id: saved.id, publicKey: new Uint8Array(saved.public_key), counter: Number(saved.counter), transports: saved.transports } });
    } catch { return failedSignIn(); }
    if (!verified.verified) return failedSignIn();
    const [user] = await query<Pick<AuthUser, 'id' | 'name' | 'email' | 'role'>>(`UPDATE account_passkeys p
      SET counter=$1,last_used_at=now() FROM users u
      WHERE p.id=$2 AND p.counter=$3 AND u.id=p.user_id AND u.status='active' RETURNING u.id,u.name,u.email,u.role`,
      [verified.authenticationInfo.newCounter, saved.id, saved.counter]);
    if (!user) return failedSignIn();
    const session = await createSession(user.id, request, 'passkey');
    return securityJson({ user: toAuthUser(user, 'passkey') }, 200, [session.cookie, cookie('', 0)]);
  }

  const user = await authenticatedUser(request);
  if (!user) return securityJson({ error: 'Sign in to manage your passkeys.' }, 401);

  if (route === 'auth/passkey/register/options') {
    if (!(await canManageCredentials(request, user.id, body.password))) {
      return securityJson({ error: 'Confirm your account password or sign in again before adding a passkey.', code: 'reauthenticate' }, 403);
    }
    const current = await query<{id: string; transports: WebAuthnCredential['transports']}>(
      'SELECT id,transports FROM account_passkeys WHERE user_id=$1 LIMIT 20', [user.id]);
    if (current.length >= 20) return securityJson({ error: 'Remove a passkey before adding another.' }, 409);
    const options = await generateRegistrationOptions({ rpName: 'Aeterna Vault', rpID, userName: user.email, userDisplayName: user.name,
      userID: new TextEncoder().encode(user.id), attestationType: 'none', excludeCredentials: current,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    return securityJson({ options }, 200, [await challengeCookie('register', options.challenge, user.id)]);
  }
  if (route === 'auth/passkey/register/complete') {
    const challenge = await consumeChallenge(request, 'register', user.id);
    const unusable = () => securityJson({ error: 'The passkey registration could not be verified. Start again.' }, 400, [cookie('', 0)]);
    if (!challenge || !body.response) return unusable();
    let verification;
    try {
      verification = await verifyRegistrationResponse({ response: body.response as RegistrationResponseJSON,
        expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
    } catch { return unusable(); }
    if (!verification.verified || !verification.registrationInfo) return unusable();
    const { credential } = verification.registrationInfo;
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : '';
    const inserted = await query(`INSERT INTO account_passkeys (id,user_id,public_key,counter,transports,label)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING RETURNING id`,
      [credential.id, user.id, Buffer.from(credential.publicKey), credential.counter, credential.transports || [], label || 'Passkey']);
    if (!inserted.length) return securityJson({ error: 'This passkey is already registered.' }, 409, [cookie('', 0)]);
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type) VALUES($1,'account.passkey_added','user')", [user.id]);
    return securityJson({ success: true }, 200, [cookie('', 0)]);
  }
  if (route === 'auth/passkey/remove') {
    if (!(await canManageCredentials(request, user.id, body.password))) {
      return securityJson({ error: 'Confirm your account password or sign in again before removing a passkey.', code: 'reauthenticate' }, 403);
    }
    await execute('DELETE FROM account_passkeys WHERE id=$1 AND user_id=$2', [String(body.id ?? ''), user.id]);
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type) VALUES($1,'account.passkey_removed','user')", [user.id]);
    return securityJson({ success: true });
  }
  return securityJson({ error: 'This passkey action is unavailable.' }, 404);
}
