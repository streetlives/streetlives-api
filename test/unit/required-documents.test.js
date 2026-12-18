import reconcileRequiredDocuments from '../../src/services/required-documents';

describe('required document row reconciliation', () => {
  const first = { id: 'first', document: 'photo ID' };
  const second = { id: 'second', document: 'Proof of address' };

  it('keeps unchanged rows when proofs are reordered', () => {
    expect(reconcileRequiredDocuments([first, second], ['Proof of address', 'photo ID']))
      .toEqual({ changed: [], added: [], removed: [] });
  });

  it('uses a field update for edited text', () => {
    expect(reconcileRequiredDocuments([first, second], ['photo ID', 'Proof of address.']))
      .toEqual({
        changed: [{ row: second, document: 'Proof of address.' }], added: [], removed: [],
      });
  });

  it('creates and removes only genuinely unmatched rows', () => {
    expect(reconcileRequiredDocuments([first, second], ['photo ID']))
      .toEqual({ changed: [], added: [], removed: [second] });
    expect(reconcileRequiredDocuments([first], ['photo ID', 'Proof of income']))
      .toEqual({ changed: [], added: ['Proof of income'], removed: [] });
  });
});
