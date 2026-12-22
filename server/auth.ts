import { query, execute } from "./db";
import { hashPassword, normalizeEmail, sha256, toBase64Url, validEmail, validPassword, verifyPassword } from "./authPrimitives";

export { hashPassword, normalizeEmail, validEmail, validPassword, verifyPassword } from "./authPrimitives";

const SESSION_COOKIE = "aeterna_session";
const SESSION_DAYS = 30;

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: "Vault Owner" | "Trustee" | "Heir / Beneficiary";
  authMethod: "Email & Passcode" | "Passkey";
  signedInAt: string;
  securityLevel: "Quantum-Proof AES-GCM";
}

function randomBytes(size: number) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return bytes;
}

function cookieValue(request: Request, name: string) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return null;
}

export async function createSession(userId: string, request: Request, method: 'password' | 'passkey' = 'password') {
  const token = toBase64Url(randomBytes(32));
  const tokenHash = await sha256(token);
  await execute("INSERT INTO sessions (user_id, token_hash, expires_at, user_agent, ip_address, auth_method) VALUES ($1, $2, NOW() + INTERVAL $$30 days$$, $3, $4, $5)", [userId, tokenHash, request.headers.get("user-agent"), request.headers.get("cf-connecting-ip"), method]);
  return {
    token,
    cookie: SESSION_COOKIE + "=" + encodeURIComponent(token) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + String(SESSION_DAYS * 86400),
  };
}

export async function destroySession(request: Request) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (token) await execute("DELETE FROM sessions WHERE token_hash = $1", [await sha256(token)]);
  return SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}

export async function authenticatedUser(request: Request) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return null;
  const rows = await query<{ id: string; name: string; email: string; role: AuthUser["role"]; auth_method: 'password' | 'passkey' }>("SELECT u.id, u.name, u.email, u.role, s.auth_method FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > NOW() AND u.status = $$active$$ LIMIT 1", [await sha256(token)]);
  if (!rows[0]) return null;
  await execute("UPDATE sessions SET last_seen_at = NOW() WHERE token_hash = $1", [await sha256(token)]);
  const { auth_method, ...user } = rows[0];
  return toAuthUser(user, auth_method);
}

export async function canManageCredentials(request: Request, userId: string, password?: unknown) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return false;
  const session = (await query<{ recent: boolean; password_hash: string }>(`SELECT s.created_at > now() - interval '10 minutes' AS recent,u.password_hash
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.user_id=$2 AND s.expires_at>now() AND u.status='active'`, [await sha256(token), userId]))[0];
  if (!session) return false;
  if (session.recent) return true;
  return typeof password === 'string' && password.length <= 256 && await verifyPassword(password, session.password_hash);
}

export function toAuthUser(row: { id: string; name: string; email: string; role: AuthUser["role"] }, method = 'password'): AuthUser {
  const { id, name, email, role } = row;
  return { id, name, email, role, authMethod: method === 'passkey' ? 'Passkey' : 'Email & Passcode', signedInAt: new Date().toISOString(), securityLevel: "Quantum-Proof AES-GCM" };
}
