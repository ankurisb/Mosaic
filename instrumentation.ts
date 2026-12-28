// instrumentation.ts
// Next.js runs register() ONCE when the server process boots, before any route,
// page, or API handler is served. The real work (DB migrations etc.) lives in
// instrumentation-node.ts and is imported only inside the Node.js branch: Next
// also compiles this file for the edge runtime (middleware.ts runs there), and
// a positive NEXT_RUNTIME check lets the bundler drop the Node-only imports
// (fs, path, crypto, better-sqlite3) from the edge build.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNode } = await import('./instrumentation-node')
    await registerNode()
  }
}
