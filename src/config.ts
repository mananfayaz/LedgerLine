// All settings come from environment variables, with safe local defaults.
// Keeping this in one place means no other file reads process.env directly.

export const config = {
  port: Number(process.env.PORT ?? 3000),
  nodeEnv: process.env.NODE_ENV ?? "development",
  databaseUrl:
    process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/ledgerline",
} as const;
