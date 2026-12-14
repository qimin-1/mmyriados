// Deployed by ai-town-os: this UI talks to the existing /api surface.
// `legacy` uses the compatibility map in src/transport.ts; `v72` would need a
// versioned /api/v1 backend, which this server does not expose yet.
window.TOWN_CONFIG = {mode:"legacy", townName:"云栖镇", contextBridge:false, base:"/api", timezone:"Asia/Shanghai", loginUrl:"/"};
