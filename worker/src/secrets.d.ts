// Runtime secrets provisioned via `wrangler secret put` (or `.dev.vars` locally).
// Bindings and vars are generated into `worker-configuration.d.ts` by `npm run cf:types`.
interface Env {
    DISCORD_WEBHOOK?: string;
    SYNC_SECRET?: string;
    GITHUB_SYNC_TOKEN?: string;
}
