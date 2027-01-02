// lib/ih-regions.ts — Siemens Insights Hub public-cloud regions and the addresses Mosaic derives from the form's
// region + tenant. Every derived value can be overridden in the form (private clouds type their own), and the setup
// checks (lib/ih-check.ts) confirm what actually answers. Shared by the checks and by provisioning.
export const IH_REGIONS: Record<string, { label: string; gateway: string; api: string; piam: string }> = {
  eu1: { label: 'Europe 1 (eu1)', gateway: 'https://gateway.eu1.mindsphere.io', api: 'https://api.eu1.siemens.app', piam: 'piam.eu1.mindsphere.io' },
  eu2: { label: 'Europe 2 (eu2)', gateway: 'https://gateway.eu2.mindsphere.io', api: 'https://api.eu2.siemens.app', piam: 'piam.eu2.mindsphere.io' },
  us1: { label: 'United States (us1)', gateway: 'https://gateway.us1.mindsphere.io', api: 'https://api.us1.siemens.app', piam: 'piam.us1.mindsphere.io' },
  cn1: { label: 'China (cn1)', gateway: 'https://gateway.cn1.mindsphere-in.cn', api: 'https://gateway.cn1.mindsphere-in.cn', piam: 'piam.cn1.mindsphere-in.cn' },
}

/** Fill the API gateway and token address from region + tenant where the form left them blank. */
export function ihResolve(v: Record<string, string>): Record<string, string> {
  const out = { ...v }
  const r = IH_REGIONS[String(v.IH_REGION || '').trim()]
  const tenant = String(v.IH_TENANT || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '')
  const style = String(v.IH_PATH_STYLE || '').trim().toLowerCase()
  if (r && !String(v.IH_API_BASE || '').trim()) out.IH_API_BASE = style === 'xcelerator' ? r.api : r.gateway
  if (r && tenant && !String(v.IH_TOKEN_URL || '').trim() && String(v.IH_AUTH || 'technical_user').trim() !== 'app_credentials') out.IH_TOKEN_URL = `https://${tenant}.${r.piam}/oauth/token`
  return out
}
