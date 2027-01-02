# Mosaic Siemens Insights Hub connector (MCP server). Mosaic runs it for you: Settings → Data sources → Industrial
# connectors → Siemens Insights Hub. Read-only unless the administrator lists write operations.
FROM node:22-alpine
WORKDIR /app
COPY ih-core.mjs ih-mcp.mjs spec-index.json /app/
USER node
EXPOSE 8814
CMD ["node", "/app/ih-mcp.mjs"]
