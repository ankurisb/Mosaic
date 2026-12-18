# MCP testbed

Lets you test Mosaic's MCP gateway against a real OPC UA chain without a plant.

- `plant-sim.mjs` — OPC UA server (port 4840, `/UA/Plant`) with two machines (PRESS-77, VMC-89). An 8-hour
  shift (2026-12-18 06:00–14:00 UTC) is back-filled into historical tags: PartCount, ScrapCount, State,
  DownReason, Temperature (with Bad/Uncertain quality points), IdealCycleTime and a writable SpeedSetpoint.
  Writes `truth.json` with the exact availability, performance, quality, OEE and downtime by reason.
- `opcua-mcp-bridge.mjs` — minimal stdio MCP server with common OPC UA tool names. `write_opcua_nodes` really
  writes, so tests prove Mosaic's block is what protects the plant.

```
cd tools/mcp-testbed && npm install && node plant-sim.mjs &
cd ../.. && OPCUA_SERVER_URL=opc.tcp://localhost:4840/UA/Plant \
  OPCUA_MCP_CMD="node tools/mcp-testbed/opcua-mcp-bridge.mjs" npx vitest run lib/mcp-opcua.sim.test.ts
```

## InfluxDB 3 (official MCP server)
- `influx-shift.mjs` writes the same shift (same seed, same `truth.json`) as line protocol (`shift.lp`):
  tables `counters` (PartCount, ScrapCount at minute end), `states` (State, DownReason at minute start), `analog`.
- Run InfluxDB 3 Core, load `shift.lp` into database `plant`, then:
```
INFLUX_DB_PRODUCT_TYPE=core INFLUX_DB_INSTANCE_URL=http://127.0.0.1:8181 INFLUX_DB_TOKEN=<admin token> \
OEE_TRUTH=tools/mcp-testbed/truth.json INFLUX_MCP_CMD="npx -y @influxdata/influxdb3-mcp-server@2.1.0" \
  npx vitest run lib/mcp-influx.sim.test.ts
```
