---
"opentrail": minor
---

Add `opentrail/agent` to record what AI agents do through their tools. `opentrailMcp` wraps an MCP server (SDK version 1 or 2), `opentrailTools` wraps AI SDK style tools, and `auditTool` wraps any function. Each call runs with the actor `{ type: "agent", onBehalfOf }`, so the events the tool logs are the agent's, and is logged as `tool.called` with its outcome, tool name, redacted arguments and duration, in one trace with those events. `agentActions` declares `tool.called` for the feed and `strictActions`.
