import { ConfigError } from '#src/config/index';
import { parseArgs } from 'node:util';

export const parseArguments: typeof parseArgs = (config) => {
  try {
    return parseArgs(config);
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
};
