'use client';

import { useEffect } from 'react';
import { AccessUnavailable } from '@/components/layout/AccessUnavailable';

// Error boundary for the admin PAGES (inside admin/layout.tsx, which handles its own lookup failure).
// Next strips a server error's message in production, so every page error gets the same fail-closed
// retry screen the (app) layout shows when the access check is unavailable.
export default function AdminError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    // Only the digest, which ties the screen to the server-side log; never the message.
    console.error('[admin-error-boundary]', error.digest ?? 'no-digest');
  }, [error]);

  return <AccessUnavailable embedded />;
}
