import { getServerEndpoints, serverThumbprints } from '../../lib/opcua-endpoints'
const url = process.argv[2]
getServerEndpoints(url, { timeoutMs: 8000 }).then(i => {
  console.log(JSON.stringify({ app: i.applicationUri, product: i.productUri, name: i.applicationName, thumbs: serverThumbprints(i), endpoints: i.endpoints.map(e => [e.securityMode, e.securityPolicyUri.split('#')[1], e.securityLevel, e.userTokenTypes.join('/'), e.certificate?.bytes]) }, null, 1))
}).catch(e => { console.log('ERR', e.message); process.exit(1) })
