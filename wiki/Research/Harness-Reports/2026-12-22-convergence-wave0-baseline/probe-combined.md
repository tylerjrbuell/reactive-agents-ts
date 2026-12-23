> Token fields are ceil(chars / 4) ESTIMATES, not tokenizer counts.

| arm | iter-0 visible tools | prefix | tools |
|---|---|---|---|
| sdk-default | (none) | stable | stable |
| sdk-builtins-file | file-read, list-directory, file-write, file-edit, grep | stable | stable |
| sdk-builtins-file-bigresult | file-read, list-directory, file-write, file-edit, grep | stable | CHURN |
| cortex-auto | brief, find, discover-tools | stable | CHURN |
| cortex-read-only | brief, find, discover-tools | stable | CHURN |
| cortex-orchestrator-home | web-search, crypto-price, http-get, file-read, list-directory, file-write, file-edit, grep, code-execute, list_autonomics, create_autonomic, update_autonomic, simulate_autonomic_trigger, run_autonomic_now, delete_autonomic, list_triggers, upsert_trigger, toggle_trigger, simulate_trigger, delete_trigger, list_connector_resources, create_connector_trigger, list_fleet_bots, get_bot_team, update_bot_team, delegate_plan, spawn_worker, list_workers, message_worker, stop_worker, clear_completed_workers, pin_memory, tidy_memory, memory_graph, spawn-agent, manage-agents, brief, activate-skill, find, request_user_input | CHURN | stable |
| cortex-agent-control | brief, find, discover-tools | stable | CHURN |

### sdk-default

Config: `.withTools()`

| iter | tool names | tool-schema chars / tok est | system-prefix chars / tok est | volatile-tail chars / tok est | systemHash | toolsHash |
|---|---|---|---|---|---|---|
| 0 | 0 | 2 / 1 | 235 / 59 | 242 / 61 | 2939ee78aef6 | 4f53cda18c2b |
| 1 | 0 | 2 / 1 | 235 / 59 | 475 / 119 | 2939ee78aef6 | 4f53cda18c2b |
| 2 | 0 | 2 / 1 | 235 / 59 | 579 / 145 | 2939ee78aef6 | 4f53cda18c2b |

### sdk-builtins-file

Config: `.withTools({ builtins: "file" })`

| iter | tool names | tool-schema chars / tok est | system-prefix chars / tok est | volatile-tail chars / tok est | systemHash | toolsHash |
|---|---|---|---|---|---|---|
| 0 | 5 | 6540 / 1635 | 403 / 101 | 242 / 61 | fc6a8a1ffef5 | 1a987cae5624 |
| 1 | 5 | 6540 / 1635 | 403 / 101 | 833 / 209 | fc6a8a1ffef5 | 1a987cae5624 |
| 2 | 5 | 6540 / 1635 | 403 / 101 | 766 / 192 | fc6a8a1ffef5 | 1a987cae5624 |

### sdk-builtins-file-bigresult

Config: `.withTools({ builtins: "file", workspace: <tmp> }), iter-0 file-read returns a 4000-char file (supplementary)`

| iter | tool names | tool-schema chars / tok est | system-prefix chars / tok est | volatile-tail chars / tok est | systemHash | toolsHash |
|---|---|---|---|---|---|---|
| 0 | 5 | 6540 / 1635 | 403 / 101 | 242 / 61 | fc6a8a1ffef5 | 1a987cae5624 |
| 1 | 6 | 8105 / 2027 | 403 / 101 | 3426 / 857 | fc6a8a1ffef5 | 902607cb8245 |
| 2 | 6 | 8105 / 2027 | 403 / 101 | 507 / 127 | fc6a8a1ffef5 | 902607cb8245 |

### cortex-auto

Config: `buildChatAgentParams session agentConfig={"provider":"test","model":"test-model","enableTools":true,"workspace":"/tmp/ra-tests-120580-xY9loe/cortex-wave0-ws-zilHsP","toolPosture":"auto"}`

| iter | tool names | tool-schema chars / tok est | system-prefix chars / tok est | volatile-tail chars / tok est | systemHash | toolsHash |
|---|---|---|---|---|---|---|
| 0 | 3 | 2907 / 727 | 438 / 110 | 242 / 61 | ccab925d85bb | a8bfd92a2809 |
| 1 | 4 | 4556 / 1139 | 438 / 110 | 767 / 192 | ccab925d85bb | 645953eb3f05 |
| 2 | 4 | 4556 / 1139 | 438 / 110 | 700 / 175 | ccab925d85bb | 645953eb3f05 |

### cortex-read-only

Config: `buildChatAgentParams session agentConfig={"provider":"test","model":"test-model","enableTools":true,"workspace":"/tmp/ra-tests-120580-xY9loe/cortex-wave0-ws-Amy0P1","toolPosture":"read-only"}`

| iter | tool names | tool-schema chars / tok est | system-prefix chars / tok est | volatile-tail chars / tok est | systemHash | toolsHash |
|---|---|---|---|---|---|---|
| 0 | 3 | 2907 / 727 | 438 / 110 | 242 / 61 | ccab925d85bb | a8bfd92a2809 |
| 1 | 4 | 4556 / 1139 | 438 / 110 | 767 / 192 | ccab925d85bb | 645953eb3f05 |
| 2 | 4 | 4556 / 1139 | 438 / 110 | 700 / 175 | ccab925d85bb | 645953eb3f05 |

### cortex-orchestrator-home

Config: `createAutonomic role=orchestrator toolPosture=auto provider=test; ensureBotHomeSession; workspace=tmp; attachAutonomicsControl(fake gateway); sessionConfig={"provider":"test","model":"test-model","toolPosture":"auto","maxIterations":25,"dynamicSubAgents":{"enabled":true},"memory":{"working":true,"episodic":true,"semantic":true},"botId":"wave0-orchestrator","botRole":"orchestrator","isBotHomeChat":true,"workspace":"/tmp/ra-tests-120580-xY9loe/cortex-wave0-ws-3sp610"}`

| iter | tool names | tool-schema chars / tok est | system-prefix chars / tok est | volatile-tail chars / tok est | systemHash | toolsHash |
|---|---|---|---|---|---|---|
| 0 | 40 | 40788 / 10197 | 3418 / 855 | 242 / 61 | 05775fd70030 | b5a1481349fe |
| 1 | 40 | 40788 / 10197 | 3495 / 874 | 767 / 192 | e4de66820402 | b5a1481349fe |
| 2 | 40 | 40788 / 10197 | 3495 / 874 | 700 / 175 | e4de66820402 | b5a1481349fe |

### cortex-agent-control

Config: `buildChatAgentParams session agentConfig={"provider":"test","model":"test-model","enableTools":true,"workspace":"/tmp/ra-tests-120580-xY9loe/cortex-wave0-ws-PZFHQE","toolPosture":"auto","agentControl":true}; attachSessionControl(stub port)`

| iter | tool names | tool-schema chars / tok est | system-prefix chars / tok est | volatile-tail chars / tok est | systemHash | toolsHash |
|---|---|---|---|---|---|---|
| 0 | 3 | 2907 / 727 | 743 / 186 | 242 / 61 | 67cfa99d7e9f | a8bfd92a2809 |
| 1 | 4 | 4556 / 1139 | 743 / 186 | 767 / 192 | 67cfa99d7e9f | 645953eb3f05 |
| 2 | 4 | 4556 / 1139 | 743 / 186 | 700 / 175 | 67cfa99d7e9f | 645953eb3f05 |
