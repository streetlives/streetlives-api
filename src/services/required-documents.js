// Reuse rows for edited proof text so their IDs and audit history remain stable.
const reconcileRequiredDocuments = (existing, proofs) => {
  const unmatched = [...existing];
  const changed = [];
  const added = [];
  // Keep equal values first; changing list order does not change the stored rows.
  proofs.forEach((proof) => {
    const index = unmatched.findIndex(row => row.document === proof);
    if (index < 0) added.push(proof);
    else unmatched.splice(index, 1);
  });
  while (unmatched.length && added.length) {
    changed.push({ row: unmatched.shift(), document: added.shift() });
  }
  return { changed, added, removed: unmatched };
};

export default reconcileRequiredDocuments;
