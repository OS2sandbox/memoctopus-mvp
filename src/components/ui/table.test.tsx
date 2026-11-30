// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Table, TableBody, TableCell, TableEmptyRow, TableHead, TableHeader, TableRow } from './table';

describe('Table', () => {
  it('renders column headers with scope=col, row headers on request, and a full-width empty row', () => {
    render(
      <Table className="custom-table">
        <TableHeader>
          <TableRow><TableHead>Navn</TableHead><TableHead>Rolle</TableHead></TableRow>
        </TableHeader>
        <TableBody>
          <TableRow><TableHead scope="row">Anna</TableHead><TableCell>bruger</TableCell></TableRow>
          <TableEmptyRow colSpan={2}>Ingen medlemmer</TableEmptyRow>
        </TableBody>
      </Table>,
    );
    expect(screen.getByRole('table')).toHaveClass('custom-table');
    expect(screen.getByRole('columnheader', { name: 'Navn' })).toHaveAttribute('scope', 'col');
    expect(screen.getByRole('rowheader', { name: 'Anna' })).toHaveAttribute('scope', 'row');
    expect(screen.getByRole('cell', { name: 'Ingen medlemmer' })).toHaveAttribute('colspan', '2');
  });
});
