export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installCachingDns } = await import("./src/server/net/dns");
    installCachingDns();
    const { initializeWebAccessKey } =
      await import("./src/server/services/webAccess");
    const { startCodexCredentialRefreshScheduler } =
      await import("./src/server/services/codexCredentialRefreshScheduler");
    const { startClaudeCredentialRefreshScheduler } =
      await import("./src/server/services/claudeCredentialRefreshScheduler");
    const { startClaudeQuotaScheduler } = await import("./src/server/services/claudeQuota");
    const { startCodexUpgradeServer } = await import("./src/server/http/codexUpgrade");
    await startCodexUpgradeServer(30881);
    initializeWebAccessKey();
    startCodexCredentialRefreshScheduler();
    startClaudeCredentialRefreshScheduler();
    startClaudeQuotaScheduler();
    const { startDubiasScheduler } = await import("./src/server/services/dubias");
    startDubiasScheduler();
    const { ensureCodexClientCatalog } = await import("./src/server/codex/clientCatalog");
    const refreshCodexClientCatalog = () => void ensureCodexClientCatalog().catch(() => {});
    refreshCodexClientCatalog();
    setInterval(refreshCodexClientCatalog, 3 * 60 * 60 * 1000).unref();
    // The first admin visit after a restart would otherwise wait for the
    // overview scan; compute it once now, off the startup path.
    const { getAdminOverviewStats } = await import("./src/server/repositories/logs");
    setTimeout(() => void getAdminOverviewStats().catch(() => {}), 5_000).unref();
  }
}
