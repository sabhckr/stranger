import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PrivacyPage } from './LegalPages.js';

describe('PrivacyPage', () => {
  it('discloses that reports keep the reporter’s hashed network address', () => {
    render(<PrivacyPage />);
    // The server stores a stable IP hash with every report (reports.reporter_ip_hash) for the
    // retention period; the policy must not claim it exists only in ban records.
    expect(screen.queryByText(/stored only inside a ban record/i)).toBeNull();
    expect(
      screen.getByText(/hashed network address of the person reporting/i, { exact: false }),
    ).toBeInTheDocument();
  });
});
