'use client';

import React from 'react';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';

// An icon button in the note box's top row. The icon alone does not say what it does,
// so its label shows as a tooltip on hover and on keyboard focus, after the shared
// Provider's delay (OnboardingProvider mounts it for every app page). `hint` is shown
// after the label, for a keyboard shortcut.
export function ToolButton({ label, hint, danger = false, children, ...button }: {
  label: string;
  hint?: string;
  danger?: boolean;
  children: React.ReactNode;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'className' | 'aria-label'>) {
  const tone = danger
    ? 'hover:bg-[var(--kill-wash)] hover:text-[var(--kill)] focus-visible:bg-[var(--kill-wash)] focus-visible:text-[var(--kill)]'
    : 'hover:bg-[var(--bg-2)] hover:text-[var(--ink)] focus-visible:bg-[var(--bg-2)] focus-visible:text-[var(--ink)]';
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={label}
          className={`inline-flex items-center justify-center gap-1 h-8 min-w-8 px-[7px] rounded-md text-[var(--muted)] transition-colors duration-150 motion-reduce:transition-none disabled:opacity-40 disabled:pointer-events-none ${tone}`}
          {...button}
        >
          {children}
        </button>
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side="bottom"
          sideOffset={6}
          className="animate-[fade-in_150ms_ease-out] data-[state=closed]:animate-[fade-out_150ms_ease-in] motion-reduce:animate-none motion-reduce:data-[state=closed]:animate-none"
          style={{
            zIndex: 60,
            background: 'var(--ink)',
            color: 'var(--bg)',
            borderRadius: 'var(--radius)',
            padding: '4px 8px',
            fontFamily: 'var(--mono)',
            fontSize: 11.5,
            whiteSpace: 'nowrap',
            boxShadow: '0 4px 14px rgba(0,0,0,0.16)',
          }}
        >
          {label}
          {hint && <span style={{ marginLeft: 8, opacity: 0.65 }}>{hint}</span>}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
