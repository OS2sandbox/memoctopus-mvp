// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Select } from './select';

const renderSelect = (props: React.ComponentProps<typeof Select> = {}) =>
  render(
    <Select label="Rolle" {...props}>
      <option value="a">A</option>
      <option value="b">B</option>
    </Select>,
  );
const describedText = (el: HTMLElement) => document.getElementById(el.getAttribute('aria-describedby')!)?.textContent;

describe('Select', () => {
  it('labels the select and reports changes', async () => {
    const onChange = vi.fn();
    renderSelect({ onChange, id: 'role-select' });
    const select = screen.getByRole('combobox', { name: 'Rolle' });
    expect(select).toHaveAttribute('id', 'role-select');
    expect(select).not.toHaveAttribute('aria-describedby');
    await userEvent.selectOptions(select, 'b');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('shows the error instead of the hint, marks the select invalid and links the message', () => {
    renderSelect({ error: 'Vælg en rolle', hint: 'ignoreres' });
    const select = screen.getByLabelText('Rolle');
    expect(select).toHaveAttribute('aria-invalid', 'true');
    expect(describedText(select)).toBe('Vælg en rolle');
    expect(screen.queryByText('ignoreres')).not.toBeInTheDocument();
  });

  it('links the hint when there is no error', () => {
    renderSelect({ hint: 'Vælg den højeste rolle' });
    const select = screen.getByLabelText('Rolle');
    expect(select).not.toHaveAttribute('aria-invalid');
    expect(describedText(select)).toBe('Vælg den højeste rolle');
  });
});
