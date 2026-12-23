import { z } from 'zod';
import { MACHINES } from './services/transfer-servers.service.js';
import { DEFAULT_BANDS, type RouteBands } from './engine/route-bands.js';

/** Drive resumable uploads require chunk sizes in multiples of 256 KiB. */
export const CHUNK_SIZE_MULTIPLE = 262_144;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(8080),
  PUBLIC_URL: z.string().url().optional(),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),

  DATABASE_URL: z.string().min(1),
  /**
   * Set on a transfer server only: this process then carries the transfers marked for it
   * and has no web address. DATABASE_URL and CREDENTIALS_KEY are those of the app.
   */
  TRANSFER_SERVER: z.enum(MACHINES).optional(),
  REDIS_URL: z.string().optional(), // required from Phase 4B

  /** 32-byte base64 key for AES-256-GCM sealing of provider credentials. */
  CREDENTIALS_KEY: z.string().refine(
    (v) => {
      try {
        return Buffer.from(v, 'base64').length === 32;
      } catch {
        return false;
      }
    },
    { message: 'CREDENTIALS_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)' },
  ),
  SESSION_SECRET: z.string().min(32).optional(), // required from Phase 2

  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  ENGINE_MAX_FILES: z.coerce.number().int().min(1).max(64).default(4),
  ENGINE_CHUNKS_PER_FILE: z.coerce.number().int().min(1).max(64).default(8),
  ENGINE_CHUNK_SIZE: z.coerce
    .number()
    .int()
    .min(CHUNK_SIZE_MULTIPLE)
    .default(8 * 1024 * 1024)
    .refine((v) => v % CHUNK_SIZE_MULTIPLE === 0, {
      message: `ENGINE_CHUNK_SIZE must be a multiple of ${CHUNK_SIZE_MULTIPLE}`,
    }),
  ENGINE_MEMORY_BUDGET_MB: z.coerce.number().int().min(64).default(384),
  /**
   * Per-destination-account daily upload cap, in decimal GB. Set below Google
   * Drive's 750 GB/day so we pause before hitting the hard limit. Decimal GB
   * (x1e9) keeps us safely under whichever unit Google means.
   */
  ENGINE_DEST_DAILY_CAP_GB: z.coerce.number().positive().max(740).default(730),
});

export interface AppConfig extends z.infer<typeof envSchema> {
  /** chunksPerFile after clamping to the memory budget. */
  engine: {
    maxFiles: number;
    chunksPerFile: number;
    chunkSize: number;
    memoryBudgetMb: number;
    /** True when ENGINE_CHUNKS_PER_FILE was reduced to fit the budget. */
    clamped: boolean;
    /** Per-destination-account daily upload cap in bytes. */
    destDailyCapBytes: number;
    /** Where a transfer split by size ("All three") divides its files between the routes. Settings can change it. */
    bands: RouteBands;
  };
}

/**
 * Parse and validate environment. Enforces the engine memory budget:
 * maxFiles × chunksPerFile × chunkSize must fit ENGINE_MEMORY_BUDGET_MB,
 * clamping chunksPerFile down if it does not.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);

  const budgetBytes = parsed.ENGINE_MEMORY_BUDGET_MB * 1024 * 1024;
  let chunksPerFile = parsed.ENGINE_CHUNKS_PER_FILE;
  let clamped = false;
  while (
    chunksPerFile > 1 &&
    parsed.ENGINE_MAX_FILES * chunksPerFile * parsed.ENGINE_CHUNK_SIZE > budgetBytes
  ) {
    chunksPerFile -= 1;
    clamped = true;
  }

  return {
    ...parsed,
    engine: {
      maxFiles: parsed.ENGINE_MAX_FILES,
      chunksPerFile,
      chunkSize: parsed.ENGINE_CHUNK_SIZE,
      memoryBudgetMb: parsed.ENGINE_MEMORY_BUDGET_MB,
      clamped,
      destDailyCapBytes: Math.round(parsed.ENGINE_DEST_DAILY_CAP_GB * 1_000_000_000),
      bands: { ...DEFAULT_BANDS },
    },
  };
}
