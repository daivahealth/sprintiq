/**
 * Pure planning for merging renamed-repo alias rows onto the canonical name
 * (`scripts/github-repo-identity.ts --merge-aliases`, ADR-0015). A renamed
 * repo (prr → pas) can hold the same PR / commit under both names; before the
 * repoId unique keys land, each alias row is either a duplicate of a canonical
 * row (deleted) or alias-only (relabelled onto the canonical name). No I/O.
 */
export interface AliasRow {
  id: string;
  repoFullName: string;
  /** The table's natural key, serialised by the caller (e.g. `branch\u0000sha`). */
  key: string;
}

export interface AliasPlan {
  deleteIds: string[];
  relabelIds: string[];
  duplicatePairs: { aliasId: string; canonicalId: string }[];
}

/**
 * Relabelling puts a row under the canonical name, where the table's unique
 * key is (tenantId, repoFullName, natural key) regardless of repoId. Returns
 * the relabel keys that already exist under the canonical name on rows of a
 * DIFFERENT (or NULL) repoId — those relabels would violate the unique key.
 */
export function findRelabelCollisions(
  relabelKeys: string[],
  canonicalRowsOtherIds: { id: string; key: string }[],
): string[] {
  const taken = new Set(canonicalRowsOtherIds.map((r) => r.key));
  return [...new Set(relabelKeys)].filter((k) => taken.has(k)).sort();
}

export function planAliasMerge(
  rows: AliasRow[],
  canonicalName: string,
): AliasPlan {
  const canon = canonicalName.toLowerCase();
  const byId = (a: AliasRow, b: AliasRow) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const sorted = [...rows].sort(byId);

  // Key → the row that will survive under the canonical name.
  const survivor = new Map<string, string>();
  for (const r of sorted) {
    if (r.repoFullName.toLowerCase() === canon && !survivor.has(r.key)) {
      survivor.set(r.key, r.id);
    }
  }

  const plan: AliasPlan = { deleteIds: [], relabelIds: [], duplicatePairs: [] };
  for (const r of sorted) {
    if (r.repoFullName.toLowerCase() === canon) continue;
    const keeper = survivor.get(r.key);
    if (keeper === undefined) {
      survivor.set(r.key, r.id);
      plan.relabelIds.push(r.id);
    } else {
      plan.deleteIds.push(r.id);
      plan.duplicatePairs.push({ aliasId: r.id, canonicalId: keeper });
    }
  }
  return plan;
}
