/** Copy of `env` whose PATH omits `node_modules/.bin` entries, so `pi` resolves to the installed one. */
export function withoutLocalBins(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
