const path = require("node:path");
const dotenv = require("dotenv");
const { z } = require("zod");

dotenv.config({ path: path.join(__dirname, ".env") });

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_PATH: z.string().min(1).default("./data/pos-practice.sqlite"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must have at least 32 characters"),
  ADMIN_BOOTSTRAP_TOKEN: z.string().min(16, "ADMIN_BOOTSTRAP_TOKEN must have at least 16 characters"),
  AI_PROVIDER: z.enum(["openai"]).default("openai"),
  AI_MODEL: z.string().trim().min(1).max(100).default("gpt-4o-mini"),
  OPENAI_API_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(12000),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(2048).default(600),
  AI_MAX_INPUT_TOKENS: z.coerce.number().int().min(512).max(16000).default(6000),
  AI_MAX_INPUT_CHARS: z.coerce.number().int().min(1000).max(100000).default(20000),
  TELEGRAM_BOT_TOKEN: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  TELEGRAM_ALLOWED_CHAT_IDS: z.string().default("").refine((value) =>
    value.split(",").map((id) => id.trim()).filter(Boolean).every((id) => /^-?\d+$/.test(id)),
  "TELEGRAM_ALLOWED_CHAT_IDS must be comma-separated numeric chat IDs"),
  REPORT_TIMEZONE: z.string().min(1).default("Asia/Jakarta").refine((value) => {
    try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; }
    catch { return false; }
  }, "REPORT_TIMEZONE must be a valid IANA timezone"),
  REPORT_SCHEDULER_ENABLED: z.preprocess((value) => value === undefined ? "false" : value,
    z.enum(["true", "false"]).transform((value) => value === "true")),
  REPORT_SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(1000).max(300000).default(15000),
  REPORT_RETRY_LIMIT: z.coerce.number().int().min(1).max(10).default(5),
});
const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues.map((issue) => issue.path.join(".") + ": " + issue.message);
  throw new Error("Invalid backend configuration: " + details.join("; "));
}
module.exports = {
  ...parsed.data,
  // app.js reads these camelCase names (the tests pass them the same way);
  // without them every bootstrap was rejected and every login failed.
  jwtSecret: parsed.data.JWT_SECRET,
  adminBootstrapToken: parsed.data.ADMIN_BOOTSTRAP_TOKEN,
  telegramAllowedChatIds: parsed.data.TELEGRAM_ALLOWED_CHAT_IDS.split(",").map((id) => id.trim()).filter(Boolean),
  databasePath: parsed.data.DATABASE_PATH === ":memory:"
    ? ":memory:"
    : path.resolve(__dirname, parsed.data.DATABASE_PATH),
};
