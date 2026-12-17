/**
 * One developer's status changes on one sub-task in a day, as paths to read:
 * To Do → In Progress, In Progress → Done becomes one path. Where the
 * statuses do not meet, someone else moved it in between, so a new one starts.
 */
export function statusPaths(changes: { from: string | null; to: string }[]): string[][] {
  const paths: string[][] = [];
  for (const { from, to } of changes) {
    const current = paths[paths.length - 1];
    if (current && from === current[current.length - 1]) {
      current.push(to);
    } else {
      paths.push([from ?? 'No status', to]);
    }
  }
  return paths;
}
