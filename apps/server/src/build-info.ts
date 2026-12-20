import { execFileSync } from 'node:child_process';

/** On a VM the app runs from a git checkout; Railway passes the same facts as variables. */
function git(...args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/** Which commit is live. Read once at boot, so it names the running build and not a newer checkout. */
export const readBuild = () => ({
  version: '0.1.0',
  commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? git('rev-parse', 'HEAD'),
  branch: process.env.RAILWAY_GIT_BRANCH ?? git('rev-parse', '--abbrev-ref', 'HEAD'),
});
