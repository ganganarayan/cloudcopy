import { and, eq, inArray, or } from 'drizzle-orm';
import { z } from 'zod/v4';
import type { AppContext } from '../api/server.js';
import { jobFiles } from '../db/schema.js';
import { CONFLICT_POLICIES, type TransferOptions } from '../engine/options.js';
import type { DuplicateReport } from '../services/files.service.js';
import { RUN_CHOICES } from '../services/transfer-servers.service.js';
import { formatBytes, formatIST } from './format.js';

/** Calls the app's own API as the user, so every check there holds here too. Throws its message. */
export type Call = <T>(method: 'GET' | 'POST', path: string, body?: object) => Promise<T>;

interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** careful: can replace files or end a transfer. */
  kind: 'read' | 'write' | 'careful';
  run: (a: z.output<S>, call: Call, ctx: AppContext) => Promise<unknown>;
}
const tool = <S extends z.ZodObject>(t: Tool<S>) => t as unknown as Tool;

interface ApiAccount {
  id: string;
  providerId: string;
  label: string;
  status: string;
  quotaTotal: number | null;
  quotaUsed: number | null;
}
interface ApiIndex {
  accountId: string;
  finishedAt: string | null;
  error: string | null;
  files: number | null;
  bytes: number | null;
  progress: { files: number } | null;
}
interface ApiEntry {
  id: string;
  name: string;
  size?: number;
  files?: number;
  unavailable?: string;
}
interface ApiJob {
  id: string;
  name: string;
  destFolderPath: string | null;
  state: string;
  server: string;
  totalFiles: number;
  totalBytes: number;
  transferredBytes: number;
  completedFiles: number;
  failedFiles: number;
  skippedFiles: number;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  speedBps?: number;
  conflicts?: number;
  /** Split by size: what each route carries. */
  routes?: { label: string; state: string; completedFiles: number; failedFiles: number; transferredBytes: number; speedBps: number }[];
}

const account = z.uuid().describe('Account id from list_accounts');
const folder = z.string().min(1).default('root').describe('Folder id from browse_folder or search_folders. "root" is the top of the account.');
const transfer = z.uuid().describe('Transfer id from start_transfer or list_transfers');
const between = {
  source_account_id: account,
  destination_account_id: account,
  item_ids: z
    .array(z.string().min(1))
    .min(1)
    .max(500)
    .describe('Ids of files and folders from browse_folder. A folder is copied with everything in it.'),
  destination_folder_id: folder,
};

const ENDED = ['completed', 'failed', 'cancelled'];
const enc = encodeURIComponent;
const size = (n: number | null | undefined) => (n == null ? null : formatBytes(n));

const summary = (j: ApiJob) => ({
  id: j.id,
  name: j.name,
  state: j.state,
  runs_on: j.server,
  destination: j.destFolderPath,
  files: {
    total: j.totalFiles,
    copied: j.completedFiles,
    skipped: j.skippedFiles,
    failed: j.failedFiles,
    waiting_for_a_choice: j.conflicts ?? 0,
  },
  copied: `${formatBytes(j.transferredBytes)} of ${formatBytes(j.totalBytes)}`,
  speed: j.speedBps ? `${formatBytes(j.speedBps)} per second` : null,
  by_route: j.routes?.map((r) => ({
    route: r.label,
    state: r.state,
    files_copied: r.completedFiles,
    files_failed: r.failedFiles,
    copied: formatBytes(r.transferredBytes),
    speed: r.speedBps ? `${formatBytes(r.speedBps)} per second` : null,
  })),
  created: formatIST(j.createdAt),
  finished: formatIST(j.finishedAt),
  error: j.error,
});

const browse = (call: Call, accountId: string, folderId: string) =>
  call<{ folders: ApiEntry[]; files: ApiEntry[] }>('GET', `/accounts/${accountId}/browse${folderId === 'root' ? '' : `?parentId=${enc(folderId)}`}`);

/** Empty for the top of the account. Fails for something that is not a folder. */
async function pathOf(call: Call, accountId: string, folderId: string): Promise<string> {
  if (folderId === 'root') return '';
  const { path } = await call<{ path: { name: string }[] }>('GET', `/accounts/${accountId}/path?folderId=${enc(folderId)}`);
  return path.map((p) => p.name).join('/');
}
const TOP = '(top of the account)';

const transferStatus = async (call: Call, ctx: AppContext, id: string) => {
  const { job } = await call<{ job: ApiJob }>('GET', `/jobs/${id}`); // fails for someone else's
  const conflicts = await ctx.db.$count(jobFiles, and(eq(jobFiles.jobId, id), waits));
  return summary({ ...job, ...ctx.engine.live(id), conflicts });
};
const waits = and(eq(jobFiles.conflict, true), eq(jobFiles.state, 'pending'));

export const tools: Tool[] = [
  tool({
    name: 'list_accounts',
    title: 'List accounts',
    description: 'The connected MEGA and Google Drive accounts, with storage used and the state of the saved file list of each. Start here.',
    input: z.object({}),
    kind: 'read',
    run: async (_a, call) => {
      const [{ accounts }, { accounts: lists }] = await Promise.all([
        call<{ accounts: ApiAccount[] }>('GET', '/accounts'),
        call<{ accounts: ApiIndex[] }>('GET', '/index'),
      ]);
      return accounts.map((a) => {
        const list = lists.find((l) => l.accountId === a.id);
        return {
          id: a.id,
          cloud: a.providerId === 'mega' ? 'MEGA' : 'Google Drive',
          label: a.label,
          status: a.status,
          storage_used: size(a.quotaUsed),
          storage_total: size(a.quotaTotal),
          file_list: {
            files: list?.files ?? null,
            size: size(list?.bytes),
            checked: formatIST(list?.finishedAt ?? null),
            being_read_now: list?.progress ? `${list.progress.files} files so far` : null,
            error: list?.error ?? null,
          },
        };
      });
    },
  }),
  tool({
    name: 'browse_folder',
    title: 'Browse a folder',
    description: 'The folders and files in one folder, with sizes. Long folders come in pages: ask again with the next offset.',
    input: z.object({
      account_id: account,
      folder_id: folder,
      offset: z.int().min(0).default(0),
      limit: z.int().min(1).max(500).default(200),
    }),
    kind: 'read',
    run: async (a, call) => {
      const r = await browse(call, a.account_id, a.folder_id);
      const all = [
        ...r.folders.map((f) => ({ id: f.id, type: 'folder', name: f.name, size: size(f.size), files: f.files })),
        ...r.files.map((f) => ({ id: f.id, type: 'file', name: f.name, size: size(f.size), cannot_be_copied: f.unavailable })),
      ];
      const end = a.offset + a.limit;
      return {
        folder: (await pathOf(call, a.account_id, a.folder_id)) || TOP,
        folders: r.folders.length,
        files: r.files.length,
        items: all.slice(a.offset, end),
        next_offset: end < all.length ? end : null,
      };
    },
  }),
  tool({
    name: 'search_folders',
    title: 'Search folders',
    description: 'Find folders anywhere in an account by a part of the name. Gives at most 50, with their full path.',
    input: z.object({ account_id: account, text: z.string().trim().min(1).max(200) }),
    kind: 'read',
    run: async (a, call) => {
      const { folders } = await call<{ folders: ApiEntry[] }>('GET', `/accounts/${a.account_id}/search?q=${enc(a.text)}`);
      return Promise.all(
        folders.slice(0, 50).map(async (f) => ({ id: f.id, name: f.name, path: await pathOf(call, a.account_id, f.id).catch(() => f.name) })),
      );
    },
  }),
  tool({
    name: 'refresh_file_list',
    title: 'Refresh the file list',
    description:
      'Read the files of an account again, in the background. Needed only when files were changed outside Cloud Copy. list_accounts shows when it is done.',
    input: z.object({ account_id: account }),
    kind: 'write',
    run: (a, call) => call('POST', `/accounts/${a.account_id}/sync`, {}),
  }),
  tool({
    name: 'check_duplicates',
    title: 'Check for duplicates',
    description:
      'Compare what would be copied with what the destination already has: in the chosen folder and elsewhere in that account. ' +
      'Use it before start_transfer and tell the user what it finds.',
    input: z.object(between),
    kind: 'read',
    run: async (a, call) => {
      const { duplicates } = await call<{ duplicates: DuplicateReport[] | null }>('POST', '/jobs/check', {
        sourceAccountId: a.source_account_id,
        destAccountId: a.destination_account_id,
        ids: a.item_ids,
        destFolderId: a.destination_folder_id,
      });
      if (!duplicates) return 'Not known yet: the file list of one of these accounts is still being made. See list_accounts.';
      return {
        items_checked: a.item_ids.length,
        already_there: duplicates.map((d) => ({
          id: d.id,
          name: d.name,
          files: d.files,
          in_the_destination_folder: d.there,
          elsewhere: d.elsewhere.map((e) => ({ ...e, size: formatBytes(e.size) })),
        })),
      };
    },
  }),
  tool({
    name: 'create_folder',
    title: 'Create a folder',
    description: 'Make a new folder in an account, for example as the destination of a transfer. Fails when the name already exists there.',
    input: z.object({ account_id: account, parent_folder_id: folder, name: z.string().trim().min(1).max(250) }),
    kind: 'write',
    run: async (a, call) => {
      await call('POST', `/accounts/${a.account_id}/folders`, { parentId: a.parent_folder_id, name: a.name });
      const { folders } = await browse(call, a.account_id, a.parent_folder_id);
      return { id: folders.find((f) => f.name === a.name)?.id ?? null, name: a.name };
    },
  }),
  tool({
    name: 'start_transfer',
    title: 'Start a transfer',
    description:
      'Copy files and folders from one account to another. The originals stay where they are. It runs on the server, so this chat and the computer can be closed. ' +
      'First tell the user what will be copied, how much and to where, and get a yes.',
    input: z.object({
      ...between,
      if_file_exists: z
        .enum(CONFLICT_POLICIES)
        .optional()
        .describe(
          'skip: leave the one that is there. skip_if_same_size: skip when the size is the same, otherwise keep both. replace_older: skip what is up to date, replace it when the source is newer, otherwise keep both. ' +
            'overwrite: always replace, the old one goes to the trash. rename: keep both. ask: wait for a choice per file (resolve_conflicts). ' +
            "Left out: the user's own default from Settings.",
        ),
      run_on: z
        .enum(RUN_CHOICES)
        .optional()
        .describe(
          'Route that carries the transfer: hostinger, google, oracle, cloudflare (MEGA to Google Drive only), or auto: the last three at once, small files on Cloudflare, ' +
            'medium on Oracle, big on Google (limits in Settings; for pairs other than MEGA to Google Drive, Google and Oracle split them). Left out: the one chosen in the app.',
        ),
    }),
    kind: 'careful',
    run: async (a, call, ctx) => {
      const { accounts } = await call<{ accounts: ApiAccount[] }>('GET', '/accounts');
      const from = accounts.find((x) => x.id === a.source_account_id);
      const to = accounts.find((x) => x.id === a.destination_account_id);
      if (!from || !to) throw new Error('One of these accounts is not connected. See list_accounts.');

      // Names and kinds come from the cloud, not from the AI app, which could get them wrong.
      const chosen: { nodeId: string; name: string; path: string; isFolder: boolean }[] = [];
      for (const id of new Set(a.item_ids)) {
        const known = await ctx.index.node(from.id, id);
        const node = known ?? (await (await ctx.index.connect(from.id)).getMetadata(id));
        const path = known ? await ctx.index.pathOf(from.id, id) : '';
        chosen.push({ nodeId: id, name: node.name, path: path || node.name, isFolder: node.isFolder });
      }
      const into = await pathOf(call, to.id, a.destination_folder_id);
      const { transferDefaults } = await call<{ transferDefaults: TransferOptions }>('GET', '/settings');
      const options: TransferOptions = {
        ...transferDefaults,
        conflictPolicy: a.if_file_exists ?? transferDefaults.conflictPolicy,
        operation: 'copy',
      };
      const { id } = await call<{ id: string }>('POST', '/jobs', {
        name: `${chosen[0]!.name}${chosen.length > 1 ? ` and ${chosen.length - 1} more` : ''}`,
        sourceAccountId: from.id,
        destAccountId: to.id,
        sourceSelection: chosen.map(({ nodeId, path, isFolder }) => ({ nodeId, path, isFolder })),
        destFolderId: a.destination_folder_id,
        destFolderPath: [to.label, into].filter(Boolean).join('/'),
        options,
        server: a.run_on,
      });
      return { transfer_id: id, items: chosen.map((c) => c.path), destination: into || TOP, options_used: options };
    },
  }),
  tool({
    name: 'list_transfers',
    title: 'List transfers',
    description: 'Transfers, newest first: state, files, size and speed right now.',
    input: z.object({ only_running: z.boolean().default(false), limit: z.int().min(1).max(100).default(20) }),
    kind: 'read',
    run: async (a, call) => {
      const { jobs } = await call<{ jobs: ApiJob[] }>('GET', '/jobs');
      return jobs
        .filter((j) => !a.only_running || !ENDED.includes(j.state))
        .slice(0, a.limit)
        .map(summary);
    },
  }),
  tool({
    name: 'get_transfer',
    title: 'Look at a transfer',
    description: 'One transfer in detail, with some of its files: those with a problem (failed, or waiting for a choice), those on their way, or all.',
    input: z.object({
      transfer_id: transfer,
      show: z.enum(['problems', 'active', 'all']).default('problems'),
      limit: z.int().min(1).max(200).default(50),
    }),
    kind: 'read',
    run: async (a, call, ctx) => {
      const status = await transferStatus(call, ctx, a.transfer_id);
      const which = {
        problems: or(eq(jobFiles.state, 'failed'), waits),
        active: inArray(jobFiles.state, ['downloading', 'uploading', 'verifying']),
        all: undefined,
      }[a.show];
      const rows = await ctx.db
        .select()
        .from(jobFiles)
        .where(and(eq(jobFiles.jobId, a.transfer_id), which))
        .orderBy(jobFiles.sourcePath)
        .limit(a.limit);
      return {
        ...status,
        shown_files: rows.map((f) => ({
          id: f.id,
          path: f.sourcePath,
          state: f.conflict && f.state === 'pending' ? 'waiting for a choice: it already exists' : f.state,
          copied: `${formatBytes(f.committedOffset)} of ${formatBytes(f.sizeBytes)}`,
          error: f.error,
        })),
      };
    },
  }),
  tool({
    name: 'control_transfer',
    title: 'Pause, resume, cancel or retry a transfer',
    description:
      'retry tries the failed files again. cancel ends the transfer for good; files already copied stay. Ask the user before you cancel.',
    input: z.object({ transfer_id: transfer, action: z.enum(['pause', 'resume', 'cancel', 'retry']) }),
    kind: 'careful',
    run: async (a, call, ctx) => {
      await call('POST', `/jobs/${a.transfer_id}/${a.action}`);
      return transferStatus(call, ctx, a.transfer_id);
    },
  }),
  tool({
    name: 'resolve_conflicts',
    title: 'Decide about files that already exist',
    description:
      'For a transfer that asks: skip, replace (the old one goes to the trash) or rename (keep both). For one file, or for all that wait.',
    input: z.object({
      transfer_id: transfer,
      action: z.enum(['skip', 'replace', 'rename']),
      file_id: z.uuid().optional().describe('File id from get_transfer. Left out: all files that wait.'),
    }),
    kind: 'careful',
    run: (a, call) => call('POST', `/jobs/${a.transfer_id}/conflicts`, { action: a.action, fileId: a.file_id }),
  }),
];

export const toolList = tools.map((t) => {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(t.input, { io: 'input' });
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema,
    annotations: { title: t.title, readOnlyHint: t.kind === 'read', destructiveHint: t.kind === 'careful', openWorldHint: false },
  };
});
