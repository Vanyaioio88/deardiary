// Runtime helpers shared by every serverless entrypoint (Node, Workers, Pages, Vercel).
// Cloudflare passes `{ request, env }`; Node/Vercel pass the request object and read process.env.

export function resolveEnv(reqOrCtx) {
  if (reqOrCtx && typeof reqOrCtx === 'object' && reqOrCtx.env && typeof reqOrCtx.env === 'object') {
    return reqOrCtx.env;
  }
  return typeof process !== 'undefined' && process.env ? process.env : {};
}
