// lib/mssql-config.ts
// One place that builds the `mssql`/tedious connection config for the SQL Server
// family — on-prem SQL Server, Azure SQL Database, Azure Synapse (dedicated pool)
// and Microsoft Fabric's Warehouse/Lakehouse SQL analytics endpoint. All four
// speak TDS, so they share one driver; they differ only in authentication:
//   - 'sql'      : classic SQL login (user + password)
//   - 'entra_sp' : Microsoft Entra ID service principal (client credentials).
//                  tedious performs the OAuth2 client-credentials token exchange
//                  itself when given this authentication block — no manual token
//                  dance. Azure SQL / Synapse / Fabric all accept Entra tokens.
//
// For 'entra_sp' the shared connection fields are reused: username = clientId,
// password_enc = clientSecret, tenant_id = directory (tenant) id. TLS is forced on
// (Azure and Fabric require an encrypted channel).
//
// Pure + unit-tested: pass the raw db_connections row; returns a tedious config.

import { decrypt } from './encrypt'

export interface MssqlConnRow {
  host?: unknown
  port?: unknown
  database_name?: unknown
  username?: unknown
  password_enc?: unknown
  ssl_mode?: unknown
  connect_timeout_ms?: unknown
  query_timeout_ms?: unknown
  /** Configured minimum for Entra sign-in (Settings → Limits); 15 s when absent. */
  entra_connect_timeout_ms?: unknown
  auth_mode?: unknown
  tenant_id?: unknown
}

export interface MssqlConfig {
  server: string
  port: number
  database?: string
  options: { encrypt: boolean; trustServerCertificate: boolean }
  connectionTimeout: number
  requestTimeout: number
  user?: string
  password?: string
  authentication?: {
    type: 'azure-active-directory-service-principal-secret'
    options: { clientId: string; clientSecret: string; tenantId: string }
  }
}

export function buildMssqlConfig(conn: MssqlConnRow): MssqlConfig {
  const authMode = (conn.auth_mode as string) || 'sql'
  const sslMode = (conn.ssl_mode as string) || 'prefer'
  const isEntra = authMode === 'entra_sp'

  const cfg: MssqlConfig = {
    server: String(conn.host || ''),
    port: Number(conn.port) || 1433,
    database: conn.database_name ? String(conn.database_name) : undefined,
    options: {
      // Entra (Azure SQL / Synapse / Fabric) requires an encrypted channel.
      encrypt: isEntra ? true : sslMode !== 'disable',
      // With Entra we validate the server cert (public Azure CA); with on-prem
      // SQL login we keep the prior permissive default unless verify-full.
      trustServerCertificate: isEntra ? false : sslMode !== 'verify-full',
    },
    // Entra adds a token round-trip, and a Fabric capacity can take seconds to wake: the setup
    // checks measured 4.4 s to first connect, so the 5 s SQL-login default is too tight there.
    connectionTimeout: isEntra ? Math.max(Number(conn.connect_timeout_ms) || 0, Number(conn.entra_connect_timeout_ms) || 15000) : (Number(conn.connect_timeout_ms) || 5000),
    requestTimeout: Number(conn.query_timeout_ms) || 30000,
  }

  if (isEntra) {
    cfg.authentication = {
      type: 'azure-active-directory-service-principal-secret',
      options: {
        clientId: String(conn.username || ''),
        clientSecret: decrypt((conn.password_enc as string) || ''),
        tenantId: String(conn.tenant_id || ''),
      },
    }
  } else {
    cfg.user = String(conn.username || '')
    cfg.password = decrypt((conn.password_enc as string) || '')
  }

  return cfg
}

/** Cap a T-SQL query at n rows the way SQL Server accepts it: TOP goes after SELECT [ALL|DISTINCT], and a query
 *  that already has its own TOP keeps it (min of the two would change its meaning less than doubling TOP breaks
 *  it). Anything that is not a plain SELECT (CTE, set operations through WITH, etc.) is returned unchanged; the
 *  caller's row cap still applies when reading the result. */
export function mssqlTop(query: string, n: number): string {
  const q = query.replace(/^\s+/, '')
  const m = q.match(/^SELECT(\s+(?:ALL|DISTINCT))?\s+/i)
  if (!m) return q
  const rest = q.slice(m[0].length)
  if (/^TOP\b/i.test(rest)) return q
  return `${q.slice(0, 6)}${m[1] || ''} TOP ${Math.max(1, Math.floor(n))} ${rest}`
}
