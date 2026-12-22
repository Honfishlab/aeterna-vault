import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import type { UserProfile } from '../types';

class AccountActionError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

export async function accountAction<T>(path: string, body: Record<string, unknown>) {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new AccountActionError(result.error || 'This action could not be completed.', result.code);
  return result as T;
}

export const passkeysSupported = () => typeof window !== 'undefined' && browserSupportsWebAuthn();
export const needsPassword = (error: unknown) => error instanceof AccountActionError && error.code === 'reauthenticate';

export async function signInWithPasskey() {
  const { options } = await accountAction<{ options: PublicKeyCredentialRequestOptionsJSON }>('/api/auth/passkey/sign-in/options', {});
  const response = await startAuthentication({ optionsJSON: options });
  return (await accountAction<{ user: UserProfile }>('/api/auth/passkey/sign-in/complete', { response })).user;
}

export async function registerPasskey(label: string, password: string) {
  const { options } = await accountAction<{ options: PublicKeyCredentialCreationOptionsJSON }>('/api/auth/passkey/register/options', { password });
  const response = await startRegistration({ optionsJSON: options });
  await accountAction('/api/auth/passkey/register/complete', { label, response });
}

export function accountActionMessage(error: unknown) {
  if (error instanceof AccountActionError) return error.message;
  return 'This action could not be completed. Try again.';
}
