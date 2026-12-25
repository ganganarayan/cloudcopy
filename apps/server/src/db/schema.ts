import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

// ── enums ────────────────────────────────────────────────────────────────────

export const jobStateEnum = pgEnum('job_state', [
  'queued',
  'preparing',
  'scanning',
  'planning',
  'running',
  'paused',
  'retrying',
  'completed',
  'failed',
  'cancelled',
]);

export const fileStateEnum = pgEnum('file_state', [
  'pending',
  'downloading',
  'uploading',
  'verifying',
  'completed',
  'failed',
  'skipped',
  'cancelled',
]);

export const chunkStateEnum = pgEnum('chunk_state', [
  'pending',
  'fetching',
  'buffered',
  'committed',
  'failed',
]);

export const jobModeEnum = pgEnum('job_mode', ['copy', 'mirror', 'incremental', 'update_only']);

export const planActionEnum = pgEnum('plan_action', [
  'copy',
  'skip',
  'overwrite',
  'rename',
  'delete',
  'archive',
]);

export const providerKindEnum = pgEnum('provider_kind', ['mega', 'gdrive']);

export const uploadSessionStateEnum = pgEnum('upload_session_state', [
  'open',
  'completed',
  'expired',
  'aborted',
]);

export const integrityAlgorithmEnum = pgEnum('integrity_algorithm', ['sha256', 'md5', 'crc32c']);

// ── users ───────────────────────────────────────────────────────────────────

/** One person, one login. What they may do inside a tenant lives in tenant_members. */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Set only for people who sign in with Google. */
    googleSub: text('google_sub').unique(),
    /** Always stored lower case. */
    email: text('email').unique().notNull(),
    /** scrypt hash. NULL = cannot sign in with a password. */
    passwordHash: text('password_hash'),
    displayName: text('display_name'),
    avatarUrl: text('avatar_url'),
    /** Platform-wide role. super_admin sits above every tenant. */
    role: text('role').$type<'super_admin' | 'user'>().notNull().default('user'),
    status: text('status').$type<'active' | 'pending' | 'disabled'>().notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  },
  (t) => [
    check('ck_users_role', sql`${t.role} IN ('super_admin','user')`),
    check('ck_users_status', sql`${t.status} IN ('active','pending','disabled')`),
  ],
);

// ── tenants ─────────────────────────────────────────────────────────────────

/** A customer workspace. Retired by status, not deleted, so its history stays intact. */
export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').unique().notNull(),
    name: text('name').notNull(),
    status: text('status').$type<'active' | 'suspended' | 'archived'>().notNull().default('active'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('ck_tenants_status', sql`${t.status} IN ('active','suspended','archived')`)],
);

export const tenantMembers = pgTable(
  'tenant_members',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<'owner' | 'admin' | 'member'>().notNull().default('member'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.userId] }),
    index('idx_tm_user').on(t.userId),
    check('ck_tm_role', sql`${t.role} IN ('owner','admin','member')`),
  ],
);

/** Per-tenant configuration. Platform-wide configuration stays in settings. */
export const tenantSettings = pgTable(
  'tenant_settings',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    /** Plain value. Exactly one of value and secret is set. */
    value: jsonb('value'),
    /** AES-256-GCM sealed value, for keys and passwords. */
    secret: bytea('secret'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.key] }),
    check('ck_ts_value_or_secret', sql`num_nonnulls(${t.value}, ${t.secret}) = 1`),
  ],
);

/** Signed-in browsers. Only a hash of the cookie is stored. */
export const userSessions = pgTable(
  'user_sessions',
  {
    tokenHash: text('token_hash').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Tenant being worked in. NULL = platform level. */
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('idx_sess_user').on(t.userId), index('idx_sess_expires').on(t.expiresAt)],
);

// ── providers / accounts ────────────────────────────────────────────────────

/** Static catalog of supported providers + their versioned capabilities. */
export const providers = pgTable('providers', {
  id: text('id').primaryKey(), // 'mega', 'gdrive'
  kind: providerKindEnum('kind').notNull(),
  displayName: text('display_name').notNull(),
  capabilities: jsonb('capabilities').notNull().default({}),
});

export const providerAccounts = pgTable(
  'provider_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Owning tenant. NULL = platform level (the super admin's own). */
    tenantId: uuid('tenant_id').references(() => tenants.id),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id),
    label: text('label').notNull(),
    /** AES-256-GCM sealed AuthState (session material only — never passwords). */
    authBlob: bytea('auth_blob').notNull(),
    /** Non-secret metadata: email, remote account id, scopes. */
    authMeta: jsonb('auth_meta').notNull().default({}),
    status: text('status').notNull().default('active'),
    quotaTotal: bigint('quota_total', { mode: 'number' }),
    quotaUsed: bigint('quota_used', { mode: 'number' }),
    quotaCheckedAt: timestamp('quota_checked_at', { withTimezone: true }),
    /** Rolling 24h upload counter for preemptive daily-cap throttling (Drive 750GB/day). */
    uploaded24h: bigint('uploaded_24h', { mode: 'number' }).notNull().default(0),
    uploaded24hResetAt: timestamp('uploaded_24h_reset_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Two indexes because NULL tenants never collide in a plain unique index.
    uniqueIndex('uq_pa_user_provider_label')
      .on(t.userId, t.providerId, t.label)
      .where(sql`${t.tenantId} IS NULL`),
    uniqueIndex('uq_pa_tenant_user_provider_label')
      .on(t.tenantId, t.userId, t.providerId, t.label)
      .where(sql`${t.tenantId} IS NOT NULL`),
    index('idx_pa_user').on(t.userId),
    index('idx_pa_tenant').on(t.tenantId),
  ],
);

// ── inventory (scanner output, reusable) ────────────────────────────────────

export const inventories = pgTable(
  'inventories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => providerAccounts.id, { onDelete: 'cascade' }),
    rootId: text('root_id'),
    rootPath: text('root_path'),
    scannedAt: timestamp('scanned_at', { withTimezone: true }).notNull().defaultNow(),
    stats: jsonb('stats').notNull().default({}), // {files, folders, bytes, durationMs}
  },
  (t) => [index('idx_inv_account').on(t.accountId, t.scannedAt)],
);

export const inventoryEntries = pgTable(
  'inventory_entries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    inventoryId: uuid('inventory_id')
      .notNull()
      .references(() => inventories.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').notNull(),
    path: text('path').notNull(),
    name: text('name').notNull(),
    isFolder: boolean('is_folder').notNull().default(false),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    checksumAlgorithm: text('checksum_algorithm'),
    checksumValue: text('checksum_value'),
    modified: timestamp('modified', { withTimezone: true }),
    mime: text('mime'),
    raw: jsonb('raw'),
  },
  (t) => [
    index('idx_ie_inventory_path').on(t.inventoryId, t.path),
    index('idx_ie_inventory_node').on(t.inventoryId, t.nodeId),
  ],
);

// ── file list of each account, so clouds are not listed again for every look ─

export const cloudNodes = pgTable(
  'cloud_nodes',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => providerAccounts.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').notNull(),
    parentId: text('parent_id'),
    name: text('name').notNull(),
    isFolder: boolean('is_folder').notNull(),
    /** For a folder: the sum of everything in it. */
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    fileCount: integer('file_count').notNull().default(0),
    modified: timestamp('modified', { withTimezone: true }),
    unavailable: text('unavailable'),
    /** Number of the full scan that saw it last. */
    gen: integer('gen').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.nodeId] }),
    index('idx_cn_parent').on(t.accountId, t.parentId),
    index('idx_cn_name').on(t.accountId, sql`lower(${t.name})`),
  ],
);

export const accountIndex = pgTable('account_index', {
  accountId: uuid('account_id')
    .primaryKey()
    .references(() => providerAccounts.id, { onDelete: 'cascade' }),
  rootId: text('root_id'),
  /** Place in the cloud's change feed, where it has one. */
  cursor: text('cursor'),
  gen: integer('gen').notNull().default(0),
  /** NULL until the first scan is complete. */
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  error: text('error'),
});

/** What was deleted here. Restorable until purge_at, then deleted for good. */
export const trashItems = pgTable(
  'trash_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => providerAccounts.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').notNull(),
    parentId: text('parent_id'),
    name: text('name').notNull(),
    path: text('path').notNull(),
    isFolder: boolean('is_folder').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    fileCount: integer('file_count').notNull(),
    /** trashed | restored | purged */
    state: text('state').notNull().default('trashed'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
    purgeAt: timestamp('purge_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('idx_trash_user').on(t.userId, t.state), index('idx_trash_due').on(t.state, t.purgeAt)],
);

// ── jobs / plans / files / chunks / sessions ────────────────────────────────

export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** Owning tenant. NULL = platform level (the super admin's own). */
    tenantId: uuid('tenant_id').references(() => tenants.id),
    sourceAccountId: uuid('source_account_id')
      .notNull()
      .references(() => providerAccounts.id),
    destAccountId: uuid('dest_account_id')
      .notNull()
      .references(() => providerAccounts.id),
    name: text('name').notNull(),
    /** The route that carries it: 'hostinger', 'google', 'oracle', 'cloudflare', or 'auto' (the last three, by file size). */
    server: text('server').notNull().default('google'),
    /** On an 'auto' transfer: the machine that lists its files and looks after it. NULL otherwise. */
    planner: text('planner'),
    state: jobStateEnum('state').notNull().default('queued'),
    mode: jobModeEnum('mode').notNull().default('copy'),
    /** [{nodeId, path, isFolder}] chosen in the dual-pane UI. */
    sourceSelection: jsonb('source_selection').notNull(),
    destFolderId: text('dest_folder_id').notNull(),
    destFolderPath: text('dest_folder_path'),
    /** {verify, dedup, conflictPolicy, archiveFolder, ...} */
    options: jsonb('options').notNull().default({}),
    totalFiles: integer('total_files').notNull().default(0),
    totalBytes: bigint('total_bytes', { mode: 'number' }).notNull().default(0),
    transferredBytes: bigint('transferred_bytes', { mode: 'number' }).notNull().default(0),
    /** Each direction's bytes and the time it was busy, for the average speeds. */
    downloadedBytes: bigint('downloaded_bytes', { mode: 'number' }).notNull().default(0),
    downloadMs: bigint('download_ms', { mode: 'number' }).notNull().default(0),
    uploadedBytes: bigint('uploaded_bytes', { mode: 'number' }).notNull().default(0),
    uploadMs: bigint('upload_ms', { mode: 'number' }).notNull().default(0),
    completedFiles: integer('completed_files').notNull().default(0),
    failedFiles: integer('failed_files').notNull().default(0),
    skippedFiles: integer('skipped_files').notNull().default(0),
    retryCount: integer('retry_count').notNull().default(0),
    error: text('error'),
    clonedFromJobId: uuid('cloned_from_job_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_jobs_active')
      .on(t.state)
      .where(sql`${t.state} IN ('queued','preparing','scanning','planning','running','retrying')`),
    index('idx_jobs_user_created').on(t.userId, t.createdAt),
    index('idx_jobs_tenant_created').on(t.tenantId, t.createdAt),
  ],
);

/** Versioned planner output — explains why an older job behaved the way it did. */
export const executionPlans = pgTable(
  'execution_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    version: integer('version').notNull().default(1),
    plannerVersion: text('planner_version').notNull(),
    options: jsonb('options').notNull().default({}),
    /** {bytesToCopy, filesToCopy, duplicatesSkipped, estDurationSec, quotaDays, ...} */
    summary: jsonb('summary').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_ep_job').on(t.jobId, t.version)],
);

export const jobPlanEntries = pgTable(
  'job_plan_entries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => executionPlans.id, { onDelete: 'cascade' }),
    action: planActionEnum('action').notNull(),
    /** CloudObject snapshot of the source entry. */
    source: jsonb('source').notNull(),
    destParentId: text('dest_parent_id'),
    resolvedName: text('resolved_name'),
    /** Why dedup/skip decided what it did: 'name+size' | 'checksum' | null. */
    dedupBasis: text('dedup_basis'),
  },
  (t) => [index('idx_jpe_plan').on(t.planId)],
);

export const jobFiles = pgTable(
  'job_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    planEntryId: bigint('plan_entry_id', { mode: 'number' }),
    state: fileStateEnum('state').notNull().default('pending'),
    /** Per-file (selective) pause. A paused file is not claimed even when its job runs. */
    paused: boolean('paused').notNull().default(false),
    /** Same name at the destination and the user chose "ask me". Stays paused until they decide. */
    conflict: boolean('conflict').notNull().default(false),
    sourceNodeId: text('source_node_id').notNull(),
    sourcePath: text('source_path').notNull(),
    destParentId: text('dest_parent_id'),
    /** Folder names below dest_parent_id, e.g. ["Photos","2019"]. NULL on jobs planned before folders were kept. */
    destDirs: jsonb('dest_dirs').$type<string[]>(),
    /** Name at the destination. NULL on older jobs: the source name is used. */
    destName: text('dest_name'),
    /** Ids of existing destination files to move to trash once this one has arrived (overwrite). */
    replaces: jsonb('replaces').$type<string[]>(),
    destFileId: text('dest_file_id'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    /** Frozen at file start; multiple of 256 KiB for Drive. */
    chunkSize: integer('chunk_size'),
    /** Bytes durably committed at the destination — THE restart checkpoint. */
    committedOffset: bigint('committed_offset', { mode: 'number' }).notNull().default(0),
    integrityAlgorithm: integrityAlgorithmEnum('integrity_algorithm').notNull().default('sha256'),
    /** Serialized incremental hash context at committed_offset. */
    integrityState: bytea('integrity_state'),
    integrityHex: text('integrity_hex'),
    /** Aux incremental MD5 (same stream pass) when dest verifies via MD5 (Drive). */
    auxMd5State: bytea('aux_md5_state'),
    auxMd5Hex: text('aux_md5_hex'),
    destChecksumHex: text('dest_checksum_hex'),
    verified: boolean('verified'),
    attempt: integer('attempt').notNull().default(0),
    error: text('error'),
    claimedBy: text('claimed_by'),
    /** The route that took the file last: 'hostinger', 'google', 'oracle' or 'cloudflare'. Set when it is claimed. */
    carriedBy: text('carried_by'),
    claimHeartbeatAt: timestamp('claim_heartbeat_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_jf_job_source').on(t.jobId, t.sourceNodeId),
    index('idx_jf_job_state').on(t.jobId, t.state),
    index('idx_jf_active')
      .on(t.state)
      .where(sql`${t.state} IN ('pending','downloading','uploading','verifying')`),
    // The next files to claim, in order, without sorting every waiting file each time.
    index('idx_jf_claim')
      .on(t.jobId, t.sourcePath)
      .where(sql`${t.state} = 'pending' AND ${t.paused} = false`),
    // The same by size, for the size bands of a transfer split between the routes.
    index('idx_jf_claim_size')
      .on(t.jobId, t.sizeBytes)
      .where(sql`${t.state} = 'pending' AND ${t.paused} = false`),
  ],
);

/** Source folders of a job, so their original dates can be set once all files are in. */
export const jobFolders = pgTable(
  'job_folders',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    /** Folder names below the job's destination folder. */
    dirs: jsonb('dirs').$type<string[]>().notNull(),
    modified: timestamp('modified', { withTimezone: true }).notNull(),
    /** When the date was set at the destination. NULL = still to do. */
    datedAt: timestamp('dated_at', { withTimezone: true }),
  },
  (t) => [index('idx_jfo_job').on(t.jobId)],
);

/**
 * Lazy chunk window: rows exist only ~64 chunks ahead of committed_offset and
 * are pruned once committed. committed_offset on job_files is the authoritative
 * checkpoint — a 2 TB file never holds more than ~64 live rows here.
 */
export const fileChunks = pgTable(
  'file_chunks',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    jobFileId: uuid('job_file_id')
      .notNull()
      .references(() => jobFiles.id, { onDelete: 'cascade' }),
    chunkIndex: integer('chunk_index').notNull(),
    byteStart: bigint('byte_start', { mode: 'number' }).notNull(),
    /** Exclusive. */
    byteEnd: bigint('byte_end', { mode: 'number' }).notNull(),
    state: chunkStateEnum('state').notNull().default('pending'),
    attempt: integer('attempt').notNull().default(0),
    error: text('error'),
    committedAt: timestamp('committed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('uq_fc_file_index').on(t.jobFileId, t.chunkIndex),
    index('idx_fc_file_state').on(t.jobFileId, t.state),
  ],
);

export const uploadSessions = pgTable(
  'upload_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobFileId: uuid('job_file_id')
      .notNull()
      .references(() => jobFiles.id, { onDelete: 'cascade' }),
    providerId: text('provider_id')
      .notNull()
      .references(() => providers.id),
    sessionUri: text('session_uri').notNull(),
    state: uploadSessionStateEnum('state').notNull().default('open'),
    lastOffset: bigint('last_offset', { mode: 'number' }).notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    etag: text('etag'),
    retryCount: integer('retry_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_us_file').on(t.jobFileId),
    index('idx_us_open')
      .on(t.state)
      .where(sql`${t.state} = 'open'`),
  ],
);

/**
 * Every upload into a destination account: a chunk, or a whole small file. The daily cap is the
 * sum of the last 24 hours of these, a true rolling window. Rows older than two days are removed.
 */
export const uploadUsage = pgTable(
  'upload_usage',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    accountId: uuid('account_id').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
  },
  (t) => [index('idx_upload_usage_account_at').on(t.accountId, t.at)],
);

// ── observability / audit ───────────────────────────────────────────────────

export const logs = pgTable(
  'logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    level: text('level').notNull(),
    category: text('category').notNull(), // 'engine'|'api'|'provider'|'auth'|'retry'|...
    jobId: uuid('job_id'), // no FK — logs outlive rows
    jobFileId: uuid('job_file_id'),
    message: text('message').notNull(),
    data: jsonb('data'),
  },
  (t) => [
    index('idx_logs_ts').on(t.ts),
    index('idx_logs_job')
      .on(t.jobId, t.ts)
      .where(sql`${t.jobId} IS NOT NULL`),
  ],
);

/** Append-only event store (audit log + notification source). Never updated except read_at. */
export const events = pgTable(
  'events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** Owning tenant. NULL = platform level (the super admin's own). */
    tenantId: uuid('tenant_id').references(() => tenants.id),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull().default({}),
    /** Set only for notification-type events when the user reads them. */
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_events_user_unread')
      .on(t.userId, t.createdAt)
      .where(sql`${t.readAt} IS NULL`),
    index('idx_events_type_created').on(t.type, t.createdAt),
    index('idx_events_tenant_created').on(t.tenantId, t.createdAt),
  ],
);

// ── config ──────────────────────────────────────────────────────────────────

export const settings = pgTable('settings', {
  key: text('key').primaryKey(), // 'engine.maxConcurrentFiles', 'bandwidth.windows', ...
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by').references(() => users.id),
});

/** Machines that carry transfers. Each one reports here every few seconds. */
export const transferServers = pgTable('transfer_servers', {
  kind: text('kind').primaryKey(), // 'hostinger', 'google', 'oracle'
  commit: text('commit'),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
});

/** AI apps (MCP) that a user has let in. Tokens are stored as hashes only. */
export const mcpConnections = pgTable(
  'mcp_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientHash: text('client_hash').notNull(),
    clientName: text('client_name').notNull(),
    accessHash: text('access_hash').notNull().unique(),
    refreshHash: text('refresh_hash').notNull().unique(),
    accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }).notNull(),
    refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [index('idx_mcp_user').on(t.userId)],
);

export const featureFlags = pgTable('feature_flags', {
  key: text('key').primaryKey(), // 'planner_v2', 'parallel_writer', ...
  enabled: boolean('enabled').notNull().default(false),
  description: text('description'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ── templates / schedules ───────────────────────────────────────────────────

export const templates = pgTable(
  'templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Owning tenant. NULL = platform level (the super admin's own). */
    tenantId: uuid('tenant_id').references(() => tenants.id),
    name: text('name').notNull(),
    sourceAccountId: uuid('source_account_id')
      .notNull()
      .references(() => providerAccounts.id, { onDelete: 'cascade' }),
    destAccountId: uuid('dest_account_id')
      .notNull()
      .references(() => providerAccounts.id, { onDelete: 'cascade' }),
    sourceSelection: jsonb('source_selection').notNull(),
    destFolderId: text('dest_folder_id').notNull(),
    destFolderPath: text('dest_folder_path'),
    options: jsonb('options').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_templates_user').on(t.userId), index('idx_templates_tenant').on(t.tenantId)],
);

export const schedules = pgTable(
  'schedules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    templateId: uuid('template_id')
      .notNull()
      .references(() => templates.id, { onDelete: 'cascade' }),
    cron: text('cron').notNull(),
    timezone: text('timezone').notNull().default('UTC'),
    enabled: boolean('enabled').notNull().default(true),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_schedules_due')
      .on(t.nextRunAt)
      .where(sql`${t.enabled} = true`),
  ],
);
