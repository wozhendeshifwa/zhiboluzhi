import { resolveRuntimePaths } from "./config.mjs";

export function createRuntimeContext(env = process.env) {
  return {
    env,
    paths: resolveRuntimePaths(env)
  };
}
