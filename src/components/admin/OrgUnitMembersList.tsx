'use client';

import { useCallback, useEffect, useState } from 'react';
import { ErrorBanner } from '@/components/ui/error-banner';
import { apiRequest } from './api';

type Member = { directoryUserUuid: string; name: string; email?: string | null };

/** Read-only list of the people in one unit; mounted on the row's first expand, so members load lazily. */
export function OrgUnitMembersList({ unitUuid, unitName, id }: { unitUuid: string; unitName: string; id: string }) {
  const [state, setState] = useState<
    { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; members: Member[] }
  >({ status: 'loading' });

  const load = useCallback(async () => {
    setState({ status: 'loading' });
    const res = await apiRequest<{ members: Member[] }>(`/api/admin/access/org-units/${unitUuid}/members`);
    setState(res.ok ? { status: 'ready', members: res.data.members } : { status: 'error', message: res.message });
  }, [unitUuid]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div id={id} className="flex flex-col gap-2 py-1 text-sm">
      {state.status === 'loading' && <p role="status" className="text-[var(--muted)]">Indlæser medlemmer …</p>}
      {state.status === 'error' && <ErrorBanner message={state.message} onRetry={() => void load()} />}
      {state.status === 'ready' &&
        (state.members.length === 0 ? (
          <p className="text-[var(--muted)]">Ingen medlemmer</p>
        ) : (
          <ul aria-label={`Medlemmer af ${unitName}`} className="flex flex-col gap-1">
            {state.members.map((m) => (
              <li key={m.directoryUserUuid} className="flex flex-wrap items-baseline gap-x-3">
                <span className="text-[var(--ink)]">{m.name}</span>
                {m.email && <span className="font-mono text-[12px] text-[var(--muted)]">{m.email}</span>}
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}
