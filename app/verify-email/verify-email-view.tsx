'use client';

import { useEffect, useState } from 'react';

export default function VerifyEmailView() {
  const [token, setToken] = useState('');
  const [status, setStatus] = useState<'loading' | 'ready' | 'verifying' | 'verified' | 'invalid' | 'error'>('loading');

  useEffect(() => {
    const value = new URLSearchParams(window.location.hash.slice(1)).get('token');
    if (value && /^[A-Za-z0-9_-]{43}$/.test(value)) {
      setToken(value);
      setStatus('ready');
    } else {
      setStatus('invalid');
    }
  }, []);

  async function verify() {
    setStatus('verifying');
    try {
      const response = await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (response.ok || response.status === 400) {
        window.history.replaceState(window.history.state, '', window.location.pathname);
        setToken('');
        setStatus(response.ok ? 'verified' : 'invalid');
      } else {
        setStatus('error');
      }
    } catch {
      setStatus('error');
    }
  }

  const message = {
    loading: 'Checking your verification link…',
    ready: 'Confirm this email address to use it with your Aeterna Vault.',
    verifying: 'Verifying your email…',
    verified: 'Your email address is verified.',
    invalid: 'This verification link is invalid or expired. Sign in to request a new email from Account Management.',
    error: 'We couldn’t verify your email right now. Try again.',
  }[status];

  return (
    <main className="min-h-screen px-4 py-16">
      <section className="cosmic-card mx-auto max-w-lg rounded-3xl p-6 sm:p-8">
        <h1 className="font-cinzel text-3xl font-bold text-[#FFF2A8]">Verify your email</h1>
        <p className="mt-4 text-sm text-[#C8B1E4]" role="status">{message}</p>
        {(status === 'ready' || status === 'verifying' || status === 'error') && (
          <button className="gold-filled-btn mt-6 px-5 py-3" type="button" disabled={status === 'verifying'} onClick={verify}>
            Verify email
          </button>
        )}
        {(status === 'verified' || status === 'invalid') && (
          <a className="gold-beveled-btn mt-6 inline-block px-5 py-3" href="/#account">Go to Aeterna Vault</a>
        )}
      </section>
    </main>
  );
}
