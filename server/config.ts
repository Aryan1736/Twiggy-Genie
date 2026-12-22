import { z } from 'zod';

export const postgresUrl = z.url({ protocol: /^postgres(?:ql)?$/ }).refine(value => {
  const url = URL.parse(value);
  const overrides = ['host', 'port', 'database', 'dbname', 'user', 'password'];
  if (!url?.hostname || url.pathname.length <= 1 || overrides.some(key => url.searchParams.has(key))) return false;
  try {
    decodeURIComponent(url.pathname);
    return true;
  } catch {
    return false;
  }
});

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: postgresUrl,
  HOST: z.union([z.ipv4(), z.ipv6()]).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_ORIGIN: z.url({ protocol: /^https?$/ }).default('http://localhost:3000'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  SESSION_TTL_SECONDS: z.coerce.number().int().min(60).max(2_592_000).default(604800),
  EVAL_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(2_592_000).default(86400),
  EVAL_RATE_LIMIT: z.coerce.number().int().min(40).max(10_000).default(120),
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().trim().optional(),
  GENIE_MODEL_ID: z.string().trim().optional(),
  WEATHER_ENABLED: z.string().trim().toLowerCase().pipe(z.enum(['true', 'false'])).default('false').transform(value => value === 'true')
}).refine(config => {
  const url = URL.parse(config.APP_ORIGIN);
  return url !== null && url.origin === config.APP_ORIGIN &&
    (config.NODE_ENV !== 'production' || url.protocol === 'https:');
}, { path: ['APP_ORIGIN'] });

export type Config = z.output<typeof configSchema>;

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map(issue => issue.path.join('.')))];
    throw new Error('Invalid configuration fields: ' + fields.join(', '));
  }
  return result.data;
}
