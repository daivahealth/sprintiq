/**
 * Repo-scoped identity for GitHub data (ADR-0015). A repository is its GitHub
 * repository id, never its name: athmahealth deletes and recreates repos under
 * the same name, and a name-keyed ref merges the two repos' PRs and commits.
 * Every ref and idempotency key that names a repo is built here.
 */
const LEGACY = 'legacy:';

export const prRef = (repoId: string, externalNumber: string): string =>
  `${repoId}#${externalNumber}`;

export const commitRef = (repoId: string, sha: string): string =>
  `${repoId}@${sha}`;

export function parsePrRef(
  ref: string,
): { repoId: string; externalNumber: string } | null {
  const sep = ref.lastIndexOf('#');
  if (sep <= 0 || sep === ref.length - 1) return null;
  return { repoId: ref.slice(0, sep), externalNumber: ref.slice(sep + 1) };
}

export const prIdempotencyKey = (
  repoId: string,
  externalNumber: string,
  eventType: string,
): string => `github:${repoId}:pr:${externalNumber}:${eventType}`;

export const commitKey = (repoId: string, sha: string): string =>
  `github:${repoId}:commit:${sha}`;

export const commitBranchKey = (
  repoId: string,
  branch: string,
  sha: string,
): string => `github:${repoId}:branch:${branch}:commit:${sha}`;

/** For a repo whose id neither GitHub nor the audit log can supply. Reported, never guessed. */
export const legacyRepoId = (repoFullName: string): string =>
  `${LEGACY}${repoFullName}`;

export const isLegacyRepoId = (repoId: string): boolean =>
  repoId.startsWith(LEGACY);
