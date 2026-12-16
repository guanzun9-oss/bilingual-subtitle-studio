import vinext from "vinext";
import { defineConfig } from "vite";
import { customDomainRoutes } from "./scripts/custom-domains.mjs";

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";

// Optional custom domains (see docs/mainland-china-access.md), written into the
// generated dist/server/wrangler.json so `wrangler deploy` binds them.
const routes = customDomainRoutes(process.env.CUSTOM_DOMAINS);

const localBindingConfig = {
  main: "./worker/index.ts",
  compatibility_flags: ["nodejs_compat"],
  ...(process.env.CUEWISE_QUOTA_DB ? {
    d1_databases: [{binding:"QUOTA", database_name:"cuewise-quota",database_id:process.env.CUEWISE_QUOTA_DB}],
    vars: {SITE_DAILY:process.env.SITE_DAILY || "0", CLIENT_DAILY:process.env.CLIENT_DAILY || "0"},
  } : {}),
  ...(routes.length > 0 ? { routes } : {}),
};

export default defineConfig(async () => {
  // Keep Wrangler and Miniflare state project-local. These are non-secret tool
  // settings; application environment belongs in ignored `.env*` files.
  process.env.WRANGLER_WRITE_LOGS ??= "false";
  process.env.WRANGLER_LOG_PATH ??= ".wrangler/logs";
  process.env.MINIFLARE_REGISTRY_PATH ??= ".wrangler/registry";

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import("@cloudflare/vite-plugin");

  return {
    server: isCodexSeatbeltSandbox
      ? { watch: { useFsEvents: false, usePolling: true } }
      : undefined,
    plugins: [
      vinext(),
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        config: localBindingConfig,
      }),
    ],
  };
});
