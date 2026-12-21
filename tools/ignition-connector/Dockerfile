# Mosaic Ignition connector (MCP server). Mosaic can run it for you: Settings → MCP servers →
# Add managed server → Ignition. Read-only: it can browse tags and read values, history and alarms.
FROM node:22-alpine
WORKDIR /app
COPY ignition-mcp.mjs /app/ignition-mcp.mjs
USER node
EXPOSE 8811
CMD ["node", "/app/ignition-mcp.mjs"]
