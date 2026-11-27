// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({ usePathname: () => '/admin/brugere/x' }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

import { AdminNav } from './AdminNav';

describe('AdminNav', () => {
  it('renders exactly the sections it is given and marks the current one by prefix', () => {
    render(
      <AdminNav
        sections={[
          { key: 'users', href: '/admin/brugere', label: 'Brugere og roller' },
          { key: 'log', href: '/admin/log', label: 'Log' },
        ]}
      />,
    );
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['Brugere og roller', 'Log']);
    expect(screen.getByRole('link', { name: 'Brugere og roller' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Log' })).not.toHaveAttribute('aria-current');
  });
});
