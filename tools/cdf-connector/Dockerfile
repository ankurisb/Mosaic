# Mosaic connector for Cognite Data Fusion and Rockwell FactoryTalk DataMosaix (MCP server). Mosaic runs it for you:
# Settings → Data sources → Industrial connectors. Read-only unless the administrator lists write operations.
FROM node:22-alpine
WORKDIR /app
COPY cdf-core.mjs cdf-mcp.mjs spec-index.json /app/
USER node
EXPOSE 8815
CMD ["node", "/app/cdf-mcp.mjs"]
