import type { CloudProvider } from '@cloudcopy/provider-sdk';
import { withRetry } from './retry.js';

/**
 * Finds and creates destination folders so the source tree can be mirrored.
 * Names match exactly (Drive and MEGA are both case-sensitive). Two source folders
 * with the same name in one place share one destination folder; their files all arrive.
 * Parallel uploads into a new folder wait for one creation, so it is never made twice.
 */
export class DestFolders {
  private listings = new Map<string, Promise<Map<string, string>>>();
  private creating = new Map<string, Promise<string>>();

  /** Drop cached listings, e.g. when a folder turned out to be gone. */
  forget(): void {
    this.listings.clear();
  }

  /** Id of an existing folder path below rootId, or null when any part is missing. */
  async find(dest: CloudProvider, accountId: string, rootId: string, dirs: string[]): Promise<string | null> {
    let id = rootId;
    for (const name of dirs) {
      const parentId = id;
      const next = (await withRetry(() => this.list(dest, accountId, parentId))).get(name);
      if (!next) return null;
      id = next;
    }
    return id;
  }

  /** Id of a folder path below rootId, creating the missing parts. */
  async ensure(dest: CloudProvider, accountId: string, rootId: string, dirs: string[]): Promise<string> {
    let id = rootId;
    for (const name of dirs) id = await this.ensureChild(dest, accountId, id, name);
    return id;
  }

  private ensureChild(dest: CloudProvider, accountId: string, parentId: string, name: string): Promise<string> {
    const key = JSON.stringify([accountId, parentId, name]);
    const running = this.creating.get(key);
    if (running) return running;
    const created = withRetry(async () => {
      const hit = (await this.list(dest, accountId, parentId)).get(name);
      if (hit) return hit;
      const listKey = JSON.stringify([accountId, parentId]);
      try {
        const folder = await dest.createFolder(parentId, name);
        // Read the map again: forget() may have replaced it while we were creating.
        (await this.list(dest, accountId, parentId)).set(name, folder.id);
        return folder.id;
      } catch (err) {
        // It may exist despite the error, so the next attempt must look again.
        this.listings.delete(listKey);
        throw err;
      }
    }).finally(() => this.creating.delete(key));
    this.creating.set(key, created);
    return created;
  }

  private list(dest: CloudProvider, accountId: string, parentId: string): Promise<Map<string, string>> {
    const key = JSON.stringify([accountId, parentId]);
    const cached = this.listings.get(key);
    if (cached) return cached;
    const listing = dest.listFolders(parentId).then((folders) => {
      // Several existing folders may share a name: always pick the oldest one.
      const sorted = [...folders].sort(
        (a, b) => (a.created?.getTime() ?? 0) - (b.created?.getTime() ?? 0) || a.id.localeCompare(b.id),
      );
      const byName = new Map<string, string>();
      for (const f of sorted) if (!byName.has(f.name)) byName.set(f.name, f.id);
      return byName;
    });
    this.listings.set(key, listing);
    listing.catch(() => {
      if (this.listings.get(key) === listing) this.listings.delete(key);
    });
    return listing;
  }
}
