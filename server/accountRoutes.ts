import { authenticatedUser, hashPassword, validPassword, verifyPassword } from "./auth";
import { execute, query } from "./db";
import { consumeAccountToken, issueAccountToken, rateLimit, sendAccountEmail, tokenHash } from "./security";
import { vaultOrigin } from "./vaultSecurityHttp";

const headers = { "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'", "X-Content-Type-Options": "nosniff" };
const json = (data: unknown, status = 200, cookie?: string) => Response.json(data, { status, headers: cookie ? { ...headers, "Set-Cookie": cookie } : headers });
const clearCookie = "aeterna_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";

export async function accountPost(route: string, request: Request, body: any): Promise<Response | null> {
  if (route === "auth/verify-email") {
    const userId = await consumeAccountToken(String(body.token || ""), "verify_email");
    if (!userId) return json({ error: "Verification token is invalid or expired." }, 400);
    await execute("UPDATE users SET email_verified_at=NOW(),updated_at=NOW() WHERE id=$1", [userId]);
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type) VALUES($1,$2,$3)", [userId,"account.email_verified","user"]);
    return json({ success: true });
  }
  if (route === "auth/reset-password") {
    if (!(await rateLimit(request,"password-reset-confirm",10,15))) return json({ error: "Too many requests. Try again later." },429);
    const password = String(body.password || "");
    if (!validPassword(password)) return json({ error: "Password must be at least 12 characters." },400);
    const [owner] = await query<{id: string; email: string}>(`WITH token AS (
      UPDATE account_tokens t SET used_at=now() FROM users u WHERE t.token_hash=$1 AND t.purpose='reset_password'
        AND t.used_at IS NULL AND t.expires_at>now() AND u.id=t.user_id AND u.status='active'
        AND NOT EXISTS (SELECT 1 FROM vault_recovery_contacts c WHERE c.user_id=u.id AND c.accepted_at IS NOT NULL)
        RETURNING t.user_id
    ), updated AS (
      UPDATE users u SET password_hash=$2,updated_at=now() FROM token WHERE u.id=token.user_id RETURNING u.id,u.email
    ), revoked AS (DELETE FROM sessions WHERE user_id IN (SELECT id FROM updated)) SELECT id,email FROM updated`,
    [await tokenHash(String(body.token || '')), await hashPassword(password)]);
    if (!owner) return json({ error: "This reset link is invalid or expired. Request a new link from Recover my vault." },400);
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type) VALUES($1,$2,$3)", [owner.id,"account.password_reset","user"]);
    await sendAccountEmail(owner.email, 'Your Aeterna Vault password changed', 'Your vault password changed through a recovery link. If this was unexpected, secure your email account and contact Aeterna.').catch(() => false);
    return json({ success: true, message: 'Your vault password was reset. Sign in to open your vault.' },200,clearCookie);
  }

  if (!["account/profile","account/password","account/session/revoke","account/delete","auth/request-verification"].includes(route)) return null;
  const user = await authenticatedUser(request);
  if (!user) return json({ error: "Authentication required." },401);
  if (route === "account/profile") {
    const name = String(body.name || "").trim().slice(0,100);
    if (!name) return json({ error: "Name is required." },400);
    await execute("UPDATE users SET name=$1,updated_at=NOW() WHERE id=$2", [name,user.id]);
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type) VALUES($1,$2,$3)", [user.id,"account.profile_updated","user"]);
    return json({ success: true,name });
  }
  if (route === "account/password") {
    const rows = await query<any>("SELECT password_hash FROM users WHERE id=$1", [user.id]);
    if (!rows[0] || !(await verifyPassword(String(body.currentPassword || ""),rows[0].password_hash))) return json({ error: "Current password is incorrect." },401);
    if (!validPassword(String(body.password || ""))) return json({ error: "New password must be at least 12 characters." },400);
    await execute("UPDATE users SET password_hash=$1,updated_at=NOW() WHERE id=$2", [await hashPassword(String(body.password)),user.id]);
    await execute("DELETE FROM sessions WHERE user_id=$1", [user.id]);
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type) VALUES($1,$2,$3)", [user.id,"account.password_changed","user"]);
    return json({ success: true },200,clearCookie);
  }
  if (route === "account/session/revoke") {
    await execute("DELETE FROM sessions WHERE id=$1 AND user_id=$2", [Number(body.id),user.id]);
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type,entity_id) VALUES($1,$2,$3,$4)", [user.id,"session.revoked","session",String(body.id)]);
    return json({ success: true });
  }
  if (route === "account/delete") {
    const rows = await query<any>("SELECT password_hash FROM users WHERE id=$1", [user.id]);
    if (!rows[0] || !(await verifyPassword(String(body.password || ""),rows[0].password_hash))) return json({ error: "Password confirmation failed." },401);
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type,entity_id) VALUES($1,$2,$3,$1)", [user.id,"account.deletion_requested","user"]);
    await execute("UPDATE users SET status=$$disabled$$,deleted_at=NOW(),updated_at=NOW() WHERE id=$1", [user.id]);
    await execute("UPDATE media_objects SET deleted_at=NOW(),purge_after=NOW()+INTERVAL $$30 days$$ WHERE user_id=$1 AND deleted_at IS NULL", [user.id]);
    await execute("DELETE FROM sessions WHERE user_id=$1", [user.id]);
    return json({ success: true,recoveryDays: 30 },200,clearCookie);
  }
  const origin = vaultOrigin(request);
  if (!origin) return json({ error: "Verification email is temporarily unavailable." },503);
  const token = await issueAccountToken(user.id,"verify_email",24);
  const verificationUrl = new URL("/verify-email", origin);
  verificationUrl.hash = new URLSearchParams({ token }).toString();
  const sent = await sendAccountEmail(user.email,"Verify your Aeterna Vault email","Verify your email: " + verificationUrl.href);
  await execute("INSERT INTO audit_events(user_id,event_type,entity_type,metadata) VALUES($1,$2,$3,$4::jsonb)", [user.id,"account.verification_requested","user",JSON.stringify({ sent })]);
  return json({ success: true,sent,message: sent ? "Verification email sent." : "Email delivery requires RESEND_API_KEY and EMAIL_FROM." });
}
