import fs from 'fs'
import path from 'path'
import { notFound } from 'next/navigation'
import DocsPage from './DocsPage'

// Map URL slug → markdown filename in docs/
const DOC_MAP: Record<string, { file: string; title: string }> = {
  'install':      { file: 'INSTALL.md',      title: 'Installation Guide' },
  'first-steps':  { file: 'FIRST_STEPS.md',  title: 'First Steps' },
  'updating':     { file: 'UPDATING.md',      title: 'Update Guide' },
  'secrets':      { file: 'SECRETS.md',       title: 'Secrets & Credentials' },
  'network':      { file: 'NETWORK.md',       title: 'Network Requirements' },
  'keycloak':     { file: 'KEYCLOAK.md',      title: 'SSO / Keycloak Setup' },
  'backup':       { file: 'BACKUP.md',        title: 'Backup & Restore' },
  'ignition':     { file: 'IGNITION.md',      title: 'Connect Ignition' },
  'opcua':        { file: 'OPCUA.md',         title: 'Connect OPC UA' },
  'litmus':       { file: 'LITMUS.md',        title: 'Connect Litmus Edge' },
  'kepware':      { file: 'KEPWARE.md',       title: 'Connect PTC Kepware' },
  'kepware-previsit': { file: 'KEPWARE_PREVISIT.md', title: 'Kepware: pre-visit pack' },
  'litmus-previsit': { file: 'LITMUS_PREVISIT.md', title: 'Litmus Edge: pre-visit pack' },
  'maximo':       { file: 'MAXIMO.md',        title: 'Connect IBM Maximo' },
  'maximo-previsit': { file: 'MAXIMO_PREVISIT.md', title: 'Maximo: pre-visit pack' },
  'fabric':       { file: 'FABRIC.md',        title: 'Connect Microsoft Fabric' },
  'limits':       { file: 'LIMITS.md',        title: 'Data source limits' },
  'pi':           { file: 'PI.md',            title: 'Connect AVEVA PI System' },
  'pi-previsit':  { file: 'PI_PREVISIT.md',   title: 'AVEVA PI: pre-visit pack' },
  'insights-hub': { file: 'INSIGHTS_HUB.md',  title: 'Connect Siemens Insights Hub' },
  'insights-hub-previsit': { file: 'INSIGHTS_HUB_PREVISIT.md', title: 'Siemens Insights Hub: pre-visit pack' },
  'connectors':   { file: 'CONNECTORS.md',    title: 'Industrial connectors: deployment guide' },
  'datamosaix':   { file: 'DATAMOSAIX.md',    title: 'Connect Rockwell FactoryTalk DataMosaix' },
  'datamosaix-previsit': { file: 'DATAMOSAIX_PREVISIT.md', title: 'Rockwell FactoryTalk DataMosaix: pre-visit pack' },
  'cognite':      { file: 'COGNITE.md',       title: 'Connect Cognite Data Fusion' },
  'cognite-previsit': { file: 'COGNITE_PREVISIT.md', title: 'Cognite Data Fusion: pre-visit pack' },
}

export async function generateStaticParams() {
  return Object.keys(DOC_MAP).map(slug => ({ slug }))
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const doc = DOC_MAP[slug]
  return { title: doc ? `${doc.title} — Mosaic` : 'Documentation — Mosaic' }
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const doc = DOC_MAP[slug]
  if (!doc) notFound()

  let content = ''
  try {
    content = fs.readFileSync(path.join(process.cwd(), 'docs', doc.file), 'utf8')
  } catch {
    notFound()
  }

  return <DocsPage title={doc.title} slug={slug} content={content} docMap={DOC_MAP} />
}
