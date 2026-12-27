// lib/api-discover.test.ts
// Unit tests for the pure discovery parsers — the Django DEBUG route-map parser
// and the collection selector. Uses a fragment shaped like the real FactoryOS
// 404 debug page that motivated this.
import { describe, it, expect } from 'vitest'
import { parseDjangoDebugRoutes, readDjangoRouteMap, includePrefixes, selectCollectionPaths, selectOperations, normaliseRoute, operationsFromOpenApi, mergeOperations, collectionsFromEdmx, parseSapCatalog, diagnoseSapActivation, collectionsFromOpenApi, filterCollectionsByBasePath } from './api-discover'

// Shaped like the REAL FactoryOS page: each <code> block is indented so its
// content starts with a newline (the path is the first non-empty line, the
// [name] a later line), and a bare <code> api/ </code> prefix node repeats
// before every leaf. One row ("assets/") puts the name AFTER </code> to cover
// the alternate layout.
const leaf = (path: string, name: string) => `
          <li>
              <code>
                api/
              </code>
              <code>
                ${path}
                [name='${name}']
              </code>
          </li>`
const DEBUG_PAGE = `
<!DOCTYPE html><html><head><title>Page not found at /api/xyz</title></head><body>
<h1>Page not found <span>(404)</span></h1>
<p>Using the URLconf defined in <code>project_config.urls</code>, Django tried these URL patterns, in this order:</p>
<ol>
  <li><code>
                admin/
              </code></li>
${leaf('openapi.json', 'openapi-json')}
${leaf('docs', 'openapi-view')}
${leaf('mes/shifts/', 'list_shifts')}
${leaf('mes/shifts/', 'create_shift')}
${leaf('mes/shifts/&lt;shift_id&gt;/', 'update_shift')}
${leaf('mes/assets/oee/', 'list_org_oee')}
${leaf('mes/assets/&lt;asset_id&gt;/oee/', 'get_asset_oee')}
${leaf('core/tenants', 'TenantAPIView_list')}
${leaf('core/sites', 'list_sites')}
${leaf('accounts/login', 'login')}
${leaf('accounts/user-menu', 'get_user_menu')}
  <li><code>
                api/
              </code><code>assets/</code> [name='list_assets']</li>
</ol>
</body></html>`

describe('parseDjangoDebugRoutes', () => {
  it('returns [] for a non-debug page', () => {
    expect(parseDjangoDebugRoutes('<html><body>Just a 404</body></html>')).toEqual([])
  })

  it('joins the include prefix with each leaf, keeps names, decodes &lt;&gt;', () => {
    const routes = parseDjangoDebugRoutes(DEBUG_PAGE)
    const paths = routes.map(r => r.path)
    expect(paths).toContain('api/mes/shifts/')
    expect(paths).toContain('api/mes/assets/<asset_id>/oee/')   // &lt;&gt; decoded
    expect(routes.find(r => r.path === 'api/mes/shifts/' && r.name === 'list_shifts')).toBeTruthy()
    expect(routes.find(r => r.path === 'api/assets/' && r.name === 'list_assets')).toBeTruthy()   // name after </code>
    expect(paths).toContain('admin/')
  })

  it('joins three nesting levels (api/ + app/ + leaf), the real FactoryOS layout', () => {
    const page = `<p>Django tried these URL patterns</p><ol>
      <li><code>api/</code><code>reporting/</code><code>runtime-report/&lt;slug1&gt;/date/&lt;slug2&gt;/</code></li>
      <li><code>
          api/
        </code><code>
          monitoring/
        </code><code>
          get-daily-summary/
          [name='daily_summary']
        </code></li></ol>`
    const routes = parseDjangoDebugRoutes(page)
    expect(routes.map(r => r.path)).toEqual(['api/reporting/runtime-report/<slug1>/date/<slug2>/', 'api/monitoring/get-daily-summary/'])
    expect(routes[1].name).toBe('daily_summary')
  })
})

describe('selectCollectionPaths', () => {
  const cols = selectCollectionPaths(parseDjangoDebugRoutes(DEBUG_PAGE))
  const paths = cols.map(c => c.path)

  it('keeps param-free resource collections, normalised with a leading slash', () => {
    expect(paths).toContain('/api/mes/shifts')
    expect(paths).toContain('/api/mes/assets/oee')
    expect(paths).toContain('/api/core/tenants')
    expect(paths).toContain('/api/core/sites')
    expect(paths).toContain('/api/accounts/user-menu')
    expect(paths).toContain('/api/assets')
  })

  it('drops routes with path parameters', () => {
    expect(paths.some(p => p.includes('<') || p.includes('asset_id') || p.includes('shift_id'))).toBe(false)
    expect(paths).not.toContain('/api/mes/assets/oee/history')  // only the param-free collection, not the <id> variant
  })

  it('drops admin, docs, spec files and auth actions', () => {
    expect(paths).not.toContain('/admin')
    expect(paths).not.toContain('/api/docs')
    expect(paths.some(p => p.includes('openapi'))).toBe(false)
    expect(paths).not.toContain('/api/accounts/login')
  })

  it('de-duplicates list+create on the same path', () => {
    expect(paths.filter(p => p === '/api/mes/shifts').length).toBe(1)
  })

  it('gives each a label', () => {
    expect(cols.every(c => c.label && c.label.length > 0)).toBe(true)
  })
})

// --- Stage 3: live $metadata (EDMX) → collections --------------------------
const EDMX_V2 = `<?xml version="1.0"?>
<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx">
 <edmx:DataServices m:DataServiceVersion="2.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
  <Schema Namespace="ZSVC" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">
   <EntityType Name="Product"><Key><PropertyRef Name="ProductID"/></Key>
     <Property Name="ProductID" Type="Edm.String"/><Property Name="Name" Type="Edm.String"/></EntityType>
   <EntityType Name="Order"><Key><PropertyRef Name="OrderID"/></Key>
     <Property Name="OrderID" Type="Edm.String"/></EntityType>
   <EntityContainer Name="C">
     <EntitySet Name="ProductSet" EntityType="ZSVC.Product"/>
     <EntitySet Name="OrderSet" EntityType="ZSVC.Order"/>
   </EntityContainer>
  </Schema>
 </edmx:DataServices>
</edmx:Edmx>`

describe('collectionsFromEdmx (live $metadata)', () => {
  const { collections, odataVersion } = collectionsFromEdmx(EDMX_V2, 'https://sap.host/sap/opu/odata/sap/ZSVC_SRV/$metadata')
  it('detects OData V2', () => { expect(odataVersion).toBe('2') })
  it('lists each entity set as a GET collection, no keyed reads', () => {
    const paths = collections.map(c => c.path).sort()
    expect(paths).toEqual(['/OrderSet', '/ProductSet'])
  })
  it('gives each a label', () => { expect(collections.every(c => c.label.length > 0)).toBe(true) })
  it('returns empty for a non-EDMX body', () => {
    expect(collectionsFromEdmx('<html>not edmx</html>').collections).toEqual([])
  })
})

describe('filterCollectionsByBasePath (list_operations drill-in)', () => {
  const cols = [
    { path: '/api/spc-analysis/results', label: 'results' },
    { path: '/api/spc-analysis', label: 'spc-analysis' },
    { path: '/api/spcx/other', label: 'other' },       // must NOT match the /api/spc-analysis prefix
    { path: '/api/redbin/qc-events', label: 'qc-events' },
  ]
  it('returns everything for a blank prefix', () => {
    expect(filterCollectionsByBasePath(cols, '').length).toBe(4)
  })
  it('keeps exact match and descendants, excludes sibling prefixes', () => {
    const out = filterCollectionsByBasePath(cols, '/api/spc-analysis').map(c => c.path)
    expect(out).toEqual(['/api/spc-analysis/results', '/api/spc-analysis'])
  })
  it('ignores a trailing slash on the prefix', () => {
    const out = filterCollectionsByBasePath(cols, '/api/redbin/').map(c => c.path)
    expect(out).toEqual(['/api/redbin/qc-events'])
  })
  it('does not partial-match a path segment (/api/spc vs /api/spc-analysis)', () => {
    expect(filterCollectionsByBasePath(cols, '/api/spc')).toEqual([])
  })
})

// --- Stage 3: SAP Gateway catalogue parser ---------------------------------
describe('parseSapCatalog', () => {
  it('parses the OData V2 catalogue shape (d.results)', () => {
    const body = { d: { results: [
      { TechnicalServiceName: 'ZPRODUCT_SRV', Title: 'Products', ServiceUrl: 'https://h/sap/opu/odata/sap/ZPRODUCT_SRV/', TechnicalServiceVersion: '0001' },
      { TechnicalServiceName: 'ZORDER_SRV', ServiceUrl: 'https://h/sap/opu/odata/sap/ZORDER_SRV/$metadata' },
    ] } }
    const svc = parseSapCatalog(body)
    expect(svc).toHaveLength(2)
    expect(svc[0]).toMatchObject({ name: 'ZPRODUCT_SRV', title: 'Products', version: '2' })
    // $metadata suffix stripped from the service URL
    expect(svc[1].serviceUrl).toBe('https://h/sap/opu/odata/sap/ZORDER_SRV')
  })
  it('parses the OData V4 catalogue shape (value[])', () => {
    const body = { value: [ { ServiceId: 'API_PRODUCT', ServiceUrl: 'https://h/sap/opu/odata4/sap/api_product/', ODataVersion: '4.0' } ] }
    const svc = parseSapCatalog(body)
    expect(svc).toHaveLength(1)
    expect(svc[0]).toMatchObject({ name: 'API_PRODUCT', version: '4' })
  })
  it('de-duplicates and tolerates junk', () => {
    const body = { d: { results: [ {}, { TechnicalServiceName: 'A', ServiceUrl: 'u1' }, { TechnicalServiceName: 'A', ServiceUrl: 'u1' } ] } }
    expect(parseSapCatalog(body)).toHaveLength(1)
  })
  it('returns [] for an unrecognised body', () => {
    expect(parseSapCatalog({ foo: 1 })).toEqual([])
    expect(parseSapCatalog(null)).toEqual([])
  })
})

// --- Stage 4: SAP activation signal ----------------------------------------
describe('collectionsFromOpenApi', () => {
  it('prepends the Swagger 2.0 basePath to each collection (FactoryOS /api case)', () => {
    const spec = {
      swagger: '2.0',
      basePath: '/api',
      paths: {
        '/monitoring/machine-status/': { get: {} },
        '/planning/orders/': { get: {} },
        '/auth/login/': { post: {} },          // no GET → dropped
        '/monitoring/machine/{id}/': { get: {} }, // path param → dropped
      },
    }
    const cols = collectionsFromOpenApi(spec).map(c => c.path)
    // selectCollectionPaths normalises away the trailing slash.
    expect(cols).toContain('/api/monitoring/machine-status')
    expect(cols).toContain('/api/planning/orders')
    expect(cols).not.toContain('/api/auth/login')
    expect(cols.some(p => p.includes('{id}'))).toBe(false)
  })
  it('does NOT prefix an OpenAPI 3 doc (servers left untouched)', () => {
    const spec = {
      openapi: '3.0.0',
      servers: [{ url: 'https://x/api' }],
      paths: { '/widgets': { get: {} } },
    }
    expect(collectionsFromOpenApi(spec).map(c => c.path)).toEqual(['/widgets'])
  })
  it('handles Swagger 2.0 with no basePath', () => {
    const spec = { swagger: '2.0', paths: { '/things': { get: {} } } }
    expect(collectionsFromOpenApi(spec).map(c => c.path)).toEqual(['/things'])
  })
})

describe('diagnoseSapActivation', () => {
  it('flags a 404 Gateway "not found for the segment" as not-activated', () => {
    const body = { error: { code: '/IWFND/CM_RMM', message: { value: "Resource not found for the segment 'ZFOO_SRV'" } } }
    const r = diagnoseSapActivation(404, body)
    expect(r.likelyInactive).toBe(true)
    expect(r.message).toMatch(/IWFND\/MAINT_SERVICE/)
  })
  it('flags a 403 "service is not active"', () => {
    expect(diagnoseSapActivation(403, '<error><message>Service is not active</message></error>').likelyInactive).toBe(true)
  })
  it('flags an XML body referencing SICF', () => {
    expect(diagnoseSapActivation(404, '<error>node not found in SICF</error>').likelyInactive).toBe(true)
  })
  it('does NOT flag a plain 404 with an unrelated body', () => {
    expect(diagnoseSapActivation(404, '{"detail":"Not found"}').likelyInactive).toBe(false)
  })
  it('does NOT flag a 2xx', () => {
    expect(diagnoseSapActivation(200, { d: { results: [] } }).likelyInactive).toBe(false)
  })
})

// --- Full catalogue: templated operations, write exclusion, merge -----------
describe('normaliseRoute', () => {
  it('turns Django converters into typed {name} params', () => {
    expect(normaliseRoute('api/reporting/runtime-report/<slug1>/date/<slug2>/')).toEqual({
      path: '/api/reporting/runtime-report/{slug1}/date/{slug2}',
      params: [{ name: 'slug1', type: 'string' }, { name: 'slug2', type: 'string' }],
    })
    expect(normaliseRoute('api/asset/<uuid:asset_id>/')!.params).toEqual([{ name: 'asset_id', type: 'uuid' }])
    expect(normaliseRoute('api/x/<int:pk>/')!.params).toEqual([{ name: 'pk', type: 'integer' }])
  })
  it('handles old-style regex groups, OpenAPI braces and Express colons', () => {
    expect(normaliseRoute('^api/orders/(?P<pk>[0-9]+)/$')).toEqual({ path: '/api/orders/{pk}', params: [{ name: 'pk', type: 'integer' }] })
    expect(normaliseRoute('/machines/{id}/status')!.path).toBe('/machines/{id}/status')
    expect(normaliseRoute('/machines/:id/status')!.path).toBe('/machines/{id}/status')
  })
  it('rejects regex leftovers and files', () => {
    expect(normaliseRoute('^api/(?:v1|v2)/x$')).toBeNull()
    expect(normaliseRoute('openapi.json')).toBeNull()
    expect(normaliseRoute('')).toBeNull()
  })
})

describe('selectOperations', () => {
  const routes = [
    { path: 'api/reporting/runtime-report/<slug1>/date/<slug2>/' },
    { path: 'api/monitoring/get-daily-summary/' },
    { path: 'api/asset/upload-asset-image/<slug>/' },
    { path: 'api/monitoring/update-asset-summary/<str:asset_id>/' },
    { path: 'api/auth/jwt/refresh/' },
    { path: 'admin/' },
    { path: 'api/docs/' },
  ]
  const r = selectOperations(routes)
  const paths = r.ops.map(o => o.path)
  it('keeps templated reads with their params', () => {
    expect(paths).toContain('/api/reporting/runtime-report/{slug1}/date/{slug2}')
    expect(r.ops.find(o => o.path.includes('runtime-report'))!.params!.length).toBe(2)
    expect(paths).toContain('/api/monitoring/get-daily-summary')
  })
  it('leaves out write-like routes and counts them', () => {
    expect(paths.some(p => p.includes('upload') || p.includes('update'))).toBe(false)
    expect(r.excludedWrites).toBe(2)
  })
  it('leaves out auth actions, admin and docs', () => {
    expect(paths.some(p => p.includes('jwt') || p.includes('admin') || p.includes('docs'))).toBe(false)
  })
  it('selectCollectionPaths keeps only the param-free ones', () => {
    expect(selectCollectionPaths(routes).map(c => c.path)).toEqual(['/api/monitoring/get-daily-summary'])
  })
})

describe('operationsFromOpenApi + mergeOperations', () => {
  const spec = {
    swagger: '2.0', basePath: '/api',
    paths: {
      '/monitoring/get-daily-summary/': { get: { operationId: 'daily' } },
      '/asset/asset/{id}/': { get: { parameters: [{ in: 'path', name: 'id', type: 'string', format: 'uuid' }] } },
    },
  }
  const specOps = operationsFromOpenApi(spec).ops
  it('keeps templated spec operations with typed params', () => {
    expect(specOps.find(o => o.path === '/api/asset/asset/{id}')!.params).toEqual([{ name: 'id', type: 'uuid' }])
  })
  it('merges spec and route map, matching paths whatever the param names', () => {
    const routeOps = selectOperations([
      { path: 'api/asset/asset/<slug>/' },
      { path: 'api/monitoring/get-daily-summary/' },
      { path: 'api/reporting/downtime-report/<slug1>/date/<slug2>/' },
    ]).ops
    const merged = mergeOperations(specOps, routeOps)
    expect(merged).toHaveLength(3)
    expect(merged.find(o => o.path === '/api/asset/asset/{id}')!.origin).toBe('both')
    expect(merged.find(o => o.path.includes('downtime-report'))!.origin).toBe('route-map')
  })
})

describe('readDjangoRouteMap (newer Django layout, proxied under /api)', () => {
  const page = (title: string, lis: string[]) => `<html><head><title>Page not found at ${title}</title></head><body>
    <p>Using the URLconf defined in <code>cfg.urls</code>, Django tried these URL patterns, in this order:</p><ol>
    ${lis.map(l => `<li>\n${l}\n</li>`).join('\n')}</ol></body></html>`
  const site: Record<string, string> = {
    '/__mosaic_discover_404__/': '<!DOCTYPE html><html><head><title>UGX.Ai</title></head><body><div id="root"></div></body></html>',
    '/api/__mosaic_discover_404__/': page('/__mosaic_discover_404__/', ['admin/', 'reporting/', 'monitoring/', "tenants/\n[name='tenants']"]),
    '/api/reporting/__mosaic_discover_404__/': page('/reporting/__mosaic_discover_404__/', [
      "reporting/\n runtime-report/&lt;slug1&gt;/date/&lt;slug2&gt;/\n[name='runtime_report']",
      "reporting/\n downtime-report/&lt;slug1&gt;/date/&lt;slug2&gt;/\n[name='downtime_report']",
    ]),
    '/api/monitoring/__mosaic_discover_404__/': page('/monitoring/__mosaic_discover_404__/', [
      "monitoring/\n get-daily-summary/\n[name='daily_summary']",
      "monitoring/\n daily-utilization-summary/&lt;str:asset_id&gt;/\n[name='util']",
      'monitoring/\n cbm/',
    ]),
    '/api/monitoring/cbm/__mosaic_discover_404__/': page('/monitoring/cbm/__mosaic_discover_404__/', ["monitoring/\ncbm/\n alerts/\n[name='alerts']"]),
  }
  const fetchPage = async (p: string) => site[p] ?? '<html>Not Found</html>'

  it('finds the /api mount, expands includes (two levels) and restores the prefix', async () => {
    const rm = await readDjangoRouteMap(fetchPage)
    expect(rm.mount).toBe('api')
    const paths = rm.routes.map(r => r.path)
    expect(paths).toContain('api/reporting/runtime-report/<slug1>/date/<slug2>/')
    expect(paths).toContain('api/monitoring/get-daily-summary/')
    expect(paths).toContain('api/monitoring/cbm/alerts/')
    expect(paths).toContain('api/tenants/')
    expect(paths.some(p => p === 'api/reporting/' || p === 'api/monitoring/')).toBe(false)
  })
  it('feeds selectOperations: templated reads kept, the profile-blocked GET left out', async () => {
    const r = selectOperations((await readDjangoRouteMap(fetchPage)).routes)
    const paths = r.ops.map(o => o.path)
    expect(paths).toContain('/api/reporting/downtime-report/{slug1}/date/{slug2}')
    expect(paths.some(p => p.includes('daily-utilization-summary'))).toBe(false)
    expect(r.excludedWrites).toBeGreaterThanOrEqual(1)
  })
  it('respects maxPages', async () => {
    const rm = await readDjangoRouteMap(fetchPage, { maxPages: 2 })
    expect(rm.pages).toBeLessThanOrEqual(2)
  })
  it('includePrefixes picks unnamed single-segment entries only', () => {
    expect(includePrefixes([{ path: 'reporting/' }, { path: 'tenants/', name: 't' }, { path: 'a/b/' }, { path: 'admin/' }])).toEqual(['reporting/'])
  })
})
