// All settings come from environment variables, with safe local defaults.
// Keeping this in one place means no other file reads process.env directly.

const nodeEnv = process.env.NODE_ENV ?? "development";

export const config = {
  port: Number(process.env.PORT ?? 3000),
  nodeEnv,
  databaseUrl:
    process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/ledgerline",
  // How many database connections the API keeps open and shares between requests.
  databasePoolSize: Number(process.env.DB_POOL_SIZE ?? 10),
  // Lets webhooks point at your own machine while developing and testing.
  // A real deployment must set NODE_ENV=production, which turns this off.
  allowLocalWebhooks: nodeEnv !== "production",
} as const;
