import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function gitRoot(dir: string): string | null {
  const dotGit = join(dir, '.git');
  const stat = statSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isDirectory()) return dir;
  // A linked worktree has a .git file pointing at <main repo>/.git/worktrees/<name>.
  const target = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
  const main = target && /^(.*)\/\.git\/worktrees\/[^/]+$/.exec(resolve(dir, target.trim()))?.[1];
  return main || dir;
}

/** The repository a directory belongs to, or the directory itself if it isn't in one. */
export function projectRoot(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      const root = gitRoot(dir);
      if (root) return root;
    } catch {
      // Unreadable: keep looking further up.
    }
    if (dirname(dir) === dir) return cwd;
  }
}
