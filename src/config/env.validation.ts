const NODE_ENVS = ['development', 'test', 'production'] as const;

export type NodeEnv = (typeof NODE_ENVS)[number];

export interface EnvironmentVariables {
  NODE_ENV: NodeEnv;
  PORT: number;
  DATABASE_URL: string;
}

function isNodeEnv(value: unknown): value is NodeEnv {
  return typeof value === 'string' && NODE_ENVS.some((env) => env === value);
}

export function validateEnv(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const errors: string[] = [];

  if (!isNodeEnv(config.NODE_ENV)) {
    errors.push('NODE_ENV must be one of: development, test, production');
  }

  const port = Number(config.PORT);
  if (
    config.PORT === undefined ||
    config.PORT === '' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    errors.push('PORT must be an integer from 1 to 65535');
  }

  if (
    typeof config.DATABASE_URL !== 'string' ||
    !/^postgres(?:ql)?:\/\/\S+$/i.test(config.DATABASE_URL)
  ) {
    errors.push('DATABASE_URL must be a PostgreSQL connection URL');
  }

  if (errors.length > 0) {
    throw new Error(`Invalid environment: ${errors.join('; ')}`);
  }

  return {
    NODE_ENV: config.NODE_ENV as NodeEnv,
    PORT: port,
    DATABASE_URL: config.DATABASE_URL as string,
  };
}
