---
name: usage
description: Check your live Antigravity quota usage (weekly and 5-hour limits across model groups) or open the Antigravity Usage side panel.
---

# Antigravity Usage Monitor

When the user asks about their Antigravity usage, quota, weekly limit, or 5-hour limit, or invokes `/usage`:

1. Run `agy usage --json` to fetch live account quota data.
2. Summarize each model group's **Weekly** and **5-Hour** remaining percentage (and `% used`) along with exact reset countdowns and local reset times.
3. Offer a one-click pill to open the full-stats side panel:
   `[Antigravity Usage](sidecar://agy-usage/usage_monitor/)`
   (Only emit the pill if the `agy-usage` plugin is enabled.)
