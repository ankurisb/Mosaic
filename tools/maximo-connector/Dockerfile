# Mosaic Maximo connector (MCP server). Mosaic runs it for you: Settings → MCP servers →
# Add from catalogue → IBM Maximo. Read-only: it only issues GET requests to Maximo's REST API.
FROM node:22-alpine
WORKDIR /app
COPY maximo-core.mjs maximo-catalog.mjs maximo-write.mjs maximo-mcp.mjs shape.mjs shape-capture.mjs /app/
USER node
EXPOSE 8812
CMD ["node", "/app/maximo-mcp.mjs"]
