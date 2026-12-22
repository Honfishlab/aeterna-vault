'use client';

import { useEffect } from 'react';
import App from '../src/App';

export default function Page() {
  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('verifyToken');
    if (token) window.location.replace('/verify-email#' + new URLSearchParams({ token }).toString());
  }, []);

  return <App />;
}
