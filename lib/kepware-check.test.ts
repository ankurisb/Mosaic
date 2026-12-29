// Kepware setup checks: the optional backup server section.
import { describe, it, expect } from 'vitest'
import { runKepwareChecks, type KepCheckDeps } from './kepware-check'

const info = (thumb: string) => ({ applicationUri: 'urn:kep', productUri: 'urn:kepware.com:KEPServerEX', applicationName: 'Kepware', endpoints: [{ securityMode: 'SignAndEncrypt', userTokenTypes: ['UserName'], certificate: { thumbprintSha1: thumb } }] }) as never
const base = { OPCUA_ENDPOINT: 'opc.tcp://a:49320', OPCUA_CERT_THUMBPRINT: 'AA', OPCUA_USERNAME: 'reader', OPCUA_PASSWORD: 'pw' }

describe('backup server checks', () => {
  it('shows the backup thumbprint to confirm, flags a cloned certificate, and compares the projects', async () => {
    const deps: KepCheckDeps = {
      endpoints: async ep => info(ep.includes('//b') ? 'AA' : 'AA'),
      tlsCert: async h => ({ sha256: h === 'b' ? 'BB' : 'AA', subject: 'CN=kep', names: [], validTo: 'Dec 1 2030 GMT', selfSigned: true }) as never,
      fetcher: async (c, p) => p === '/project/channels' ? { status: 200, body: JSON.stringify(c.host === 'b' ? [{}, {}] : [{}, {}, {}]) } : { status: 404, body: '' },
    }
    const r1 = await runKepwareChecks({ ...base, OPCUA_ENDPOINT_BACKUP: 'opc.tcp://b:49320' }, deps)
    expect(r1.steps.find(s => s.id === 'backup_opcua_cert')?.status).toBe('fail')
    expect(r1.backup_opc_thumbprints).toEqual(['AA'])
    const r2 = await runKepwareChecks({ ...base, OPCUA_ENDPOINT_BACKUP: 'opc.tcp://b:49320', OPCUA_CERT_THUMBPRINT_BACKUP: 'AA',
      KEPWARE_CONFIG_URL: 'https://a:57512', KEPWARE_CONFIG_CERT_SHA256: 'AA', KEPWARE_USERNAME: 'reader', KEPWARE_PASSWORD: 'pw',
      KEPWARE_CONFIG_URL_BACKUP: 'https://b:57512', KEPWARE_CONFIG_CERT_SHA256_BACKUP: 'BB' }, deps)
    expect(r2.steps.find(s => s.id === 'backup_opcua_cert')?.status).toBe('pass')
    expect(r2.steps.find(s => s.id === 'backup_same_cert')?.status).toBe('warn')
    const login = r2.steps.find(s => s.id === 'backup_config_login')!
    expect(login.status).toBe('warn')
    expect(login.detail).toMatch(/2 channel\(s\) and the primary 3/)
  })
  it('a backup that does not answer is a warning, not a failure', async () => {
    const deps: KepCheckDeps = { endpoints: async ep => { if (ep.includes('//b')) throw new Error('ETIMEDOUT'); return info('AA') }, tlsCert: async () => { throw new Error('x') }, fetcher: async () => ({ status: 200, body: '[]' }) }
    const r = await runKepwareChecks({ ...base, OPCUA_ENDPOINT_BACKUP: 'opc.tcp://b:49320' }, deps)
    expect(r.steps.find(s => s.id === 'backup_opcua')?.status).toBe('warn')
  })
})
