import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';

/** Bind a check receipt to the selected project, including untracked sources.
 * Don't traverse links or include Git internals and installed node modules.
 * Errors propagate so incomplete snapshots cannot authorize settlement.
 */
export async function workspaceDigest(root: string): Promise<string> {
  const hash = createHash('sha256');
  async function visit(dir: string): Promise<void> {
    for (const name of (await readdir(join(root, dir))).sort()) {
      if (name === '.git' || name === 'node_modules') continue;
      const relative = join(dir, name);
      const file = join(root, relative);
      const stat = await lstat(file);
      hash.update(JSON.stringify([relative, stat.mode]));
      if (stat.isDirectory()) await visit(relative);
      else if (stat.isSymbolicLink()) hash.update(JSON.stringify(await readlink(file)));
      else if (stat.isFile()) {
        const content = createHash('sha256');
        for await (const chunk of createReadStream(file)) content.update(chunk);
        hash.update(content.digest());
      }
    }
  }
  await visit('');
  return hash.digest('hex');
}
