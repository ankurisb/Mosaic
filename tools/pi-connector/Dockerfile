# Mosaic AVEVA PI connector (MCP server). Mosaic runs it for you: Settings → Data sources → Industrial connectors →
# AVEVA PI. Read-only: it only issues GET requests to PI Web API.
FROM node:22-alpine
WORKDIR /app
COPY pi-core.mjs pi-mcp.mjs /app/
USER node
EXPOSE 8813
CMD ["node", "/app/pi-mcp.mjs"]
