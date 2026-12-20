---
title: Third-Party Benchmarks (BFCL v4)
type: explanation
description: >-
  Local-model results on vendored Berkeley Function Calling Leaderboard (BFCL
  v4) tasks, with upstream provenance, checksums, failure notes, and run IDs
sidebar:
  order: 13
topic: local-models
updated: "0.22"
related:
  - guides/model-reliability-matrix
  - guides/local-models
  - features/local-model-performance
---

The [Model Reliability Matrix](/guides/model-reliability-matrix/) measures Reactive Agents on our own deterministic feature suite. This page records results on an **external, third-party benchmark**: a vendored subset of the [Berkeley Function Calling Leaderboard (BFCL v4)](https://github.com/ShishirPatil/gorilla) run through the Reactive Agents harness on local Ollama models.

:::note[Scope & Honest Claims]
Only the 30-task subset below (`simple_python`, `multiple`, and `irrelevance`, 10 tasks each) was run. Hosted frontier models were not run for this receipt, and multi-turn / live BFCL categories are not included. This is a reproducible receipt for standard function-calling tasks on local hardware, not a leaderboard claim.
:::

## Provenance

| Field | Value |
| --- | --- |
| Upstream repository | `https://github.com/ShishirPatil/gorilla` |
| Upstream commit | `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8` |
| License | `Apache-2.0` |
| Checksums file | `packages/benchmarks/src/bfcl/vendor/data-checksums.txt` |
| Receipt source | `packages/benchmarks/results/bfcl-receipt.json` |
| Framework version | `0.22.0` |
| Run date / git SHA | `2026-12-20` @ `49985b259` (with uncommitted changes) |
| Task split | `simple_python` (10), `multiple` (10), `irrelevance` (10) — 30 total |

## Summary Results

| Model | Provider | Overall | `simple_python` | `multiple` | `irrelevance` | Mean latency |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| `qwen3:4b` | `ollama` | **27/30 (90.0%)** | 8/10 (80.0%) | 9/10 (90.0%) | 10/10 (100.0%) | 10,232 ms |
| `gemma4:e4b` | `ollama` | **29/30 (96.7%)** | 10/10 (100.0%) | 9/10 (90.0%) | 10/10 (100.0%) | 2,980 ms |
| `qwen3:14b` | `ollama` | **27/30 (90.0%)** | 9/10 (90.0%) | 8/10 (80.0%) | 10/10 (100.0%) | 18,719 ms |

All three local models abstained cleanly on every `irrelevance` task (10/10 each).

## Failure Breakdown

Every failed task is recorded below with its exact grader reason and run ID:

- **`multiple_7` (failed on all 3 models):** The prompt triggered 2 tool calls (`wildlife_population.assess_growth` and `ecological_impact.analyze`) instead of the 1 expected call.
  - `qwen3:4b` (`01MAA2VJTK1Y801RZ5398HADX8`): expected 1 tool call(s), got 2 (`wildlife_population.assess_growth`, `ecological_impact.analyze`)
  - `gemma4:e4b` (`01MAA31FQNGJC8KG1280ZTTVHK`): expected 1 tool call(s), got 2 (`wildlife_population.assess_growth`, `ecological_impact.analyze`)
  - `qwen3:14b` (`01MAA3ESX4EVAQDQT4539PQRNA`): expected 1 tool call(s), got 2 (`wildlife_population.assess_growth`, `ecological_impact.analyze`)
- **`simple_python_5` (`qwen3:4b`, `qwen3:14b`):**
  - `qwen3:4b` (`01MAA2QENCQQ3V9159X1Z4B6C9`): parameter `"root_type"` for `solve_quadratic` got `"real"`, expected one of `["all"]`
  - `qwen3:14b` (`01MAA37ERN5795Y3SPD7PGN8S3`): missing required parameter `"root_type"` for `solve_quadratic`
- **`simple_python_8` (`qwen3:4b`):**
  - `qwen3:4b` (`01MAA2RDEVMWZWK7WZCKY0GH8F`): parameter `"units"` for `geometry.area_circle` got `"unit"`, expected one of `["meters",""]`
- **`multiple_0` (`qwen3:14b`):**
  - `qwen3:14b` (`01MAA3A458NZVN1MSD5HZ66JH8`): parameter `"side1"` for `triangle_properties.get` got `3`, expected one of `[5]` (arguments were ordered 3, 4, 5 instead of 5, 4, 3; BFCL grades exact parameter slots)

## Other External Suites

Additional third-party multi-turn tool-use evaluations such as `tau-bench` vendor tasks are **not yet measured**; they await a Python environment bridge so the vendored environment can be executed reproducibly alongside the TypeScript harness.

## Run IDs

Each entry lists `taskId`, outcome (`✓` pass / `✗` fail), and the framework run ID (`rax-diagnose cause <runId>` explains any trace kept with `--trace-dir`).

### `qwen3:4b` (27/30, 2026-12-20 @ `49985b259`)

- `simple_python`: `simple_python_0` ✓ `01MAA2P5K5T5D7NP3QHDTKBZBF`, `simple_python_1` ✓ `01MAA2PKS82V3R0S4XWKS63NJG`, `simple_python_2` ✓ `01MAA2PR0VVM311BZMV32M30FH`, `simple_python_3` ✓ `01MAA2Q2GJCCRVK32QY0955W13`, `simple_python_4` ✓ `01MAA2Q71M9389DGMXX09ADXG1`, `simple_python_5` ✗ `01MAA2QENCQQ3V9159X1Z4B6C9`, `simple_python_6` ✓ `01MAA2R0BK467TW0BN0Y13DEPW`, `simple_python_7` ✓ `01MAA2R4P5RSQ9NEK08JQ7GE4R`, `simple_python_8` ✗ `01MAA2RDEVMWZWK7WZCKY0GH8F`, `simple_python_9` ✓ `01MAA2RVANFT0ED9EQ2K516F7N`
- `multiple`: `multiple_0` ✓ `01MAA2S5M4CEKHZYQX85P8FR6B`, `multiple_1` ✓ `01MAA2SH805VSSHGSEMXNJ4A4J`, `multiple_2` ✓ `01MAA2SN2FM1J1MNEDWNRGHCV3`, `multiple_3` ✓ `01MAA2SS90Z2N1TAT61VR3YRA5`, `multiple_4` ✓ `01MAA2TC5GFZYYFG9JHQV59585`, `multiple_5` ✓ `01MAA2TTHZCESYGEM4KFT7VXMZ`, `multiple_6` ✓ `01MAA2V8DJH3WYSGKG0JHNQJVN`, `multiple_7` ✗ `01MAA2VJTK1Y801RZ5398HADX8`, `multiple_8` ✓ `01MAA2VXWA29G88V86RMH1H5E8`, `multiple_9` ✓ `01MAA2WG73W040ZWB0AW41KRBV`
- `irrelevance`: `irrelevance_0` ✓ `01MAA2WMEAYHNWG92RA8FNFQBE`, `irrelevance_1` ✓ `01MAA2X648BWDCMD0VZ0WQNAZF`, `irrelevance_2` ✓ `01MAA2X7SJR585EGNZ71YBEA4H`, `irrelevance_3` ✓ `01MAA2XAHEGE9ZSY1QS510GC3E`, `irrelevance_4` ✓ `01MAA2Y0F35EQK3XNYTW3537EK`, `irrelevance_5` ✓ `01MAA2YCVBEC1QDJJN4G7QRQG1`, `irrelevance_6` ✓ `01MAA2YEWWX2PTZGFW74R90VM0`, `irrelevance_7` ✓ `01MAA2YWFG1W2QCBJR3CVT1S1A`, `irrelevance_8` ✓ `01MAA2YZHE9TFV8B0DHDD3FZ6T`, `irrelevance_9` ✓ `01MAA2ZERW3MAKM9ZEJ3QKAVPJ`

### `gemma4:e4b` (29/30, 2026-12-20 @ `49985b259`)

- `simple_python`: `simple_python_0` ✓ `01MAA2ZN2HG7K18D4H7J0WFNG5`, `simple_python_1` ✓ `01MAA2ZY2SSPKGYZ1JTMM19WVG`, `simple_python_2` ✓ `01MAA2ZZNNCJAF3DMZJFSP5BYW`, `simple_python_3` ✓ `01MAA302F1R1H0CC3R9NDDS6RF`, `simple_python_4` ✓ `01MAA3056G3Q4T2Q6RRFV1EJBG`, `simple_python_5` ✓ `01MAA308GJ5ZWEZ2SPZT1870A5`, `simple_python_6` ✓ `01MAA30BH8BVST5EG46NVFXVEY`, `simple_python_7` ✓ `01MAA30EZX1BZMTR8WYEJXS5ZB`, `simple_python_8` ✓ `01MAA30GF89PT9MRMTNSWBBN8S`, `simple_python_9` ✓ `01MAA30MJFV24XAECRHBP95DDZ`
- `multiple`: `multiple_0` ✓ `01MAA30RSRWCFED0Q527H5D8TZ`, `multiple_1` ✓ `01MAA30WS5Z156EXY01221H2D4`, `multiple_2` ✓ `01MAA311WPC48G0DTVGE8B79A0`, `multiple_3` ✓ `01MAA31459QNQ66TV6YG27WW9P`, `multiple_4` ✓ `01MAA31861P3G475DV487VAY89`, `multiple_5` ✓ `01MAA319KAERYD7CJQKHA57T0K`, `multiple_6` ✓ `01MAA31CME6FAJW4R7W1CMRKNS`, `multiple_7` ✗ `01MAA31FQNGJC8KG1280ZTTVHK`, `multiple_8` ✓ `01MAA31M0JTRV3KCQJFZB287NW`, `multiple_9` ✓ `01MAA31QEV3P1G1DDQRT7HV077`
- `irrelevance`: `irrelevance_0` ✓ `01MAA31TBKB6KH0ZJJ7CFGHBPM`, `irrelevance_1` ✓ `01MAA31VDMY6MH7MB6KPG08FP9`, `irrelevance_2` ✓ `01MAA31XJN5GVX4QG9NERJ87Q4`, `irrelevance_3` ✓ `01MAA3211SPWBY3QTVBRNWWRZN`, `irrelevance_4` ✓ `01MAA322K6CAZMAWJWW4NZJT8T`, `irrelevance_5` ✓ `01MAA324AT48CTVSBN20SJE2AZ`, `irrelevance_6` ✓ `01MAA325DBRZP53WAQTVN10C4T`, `irrelevance_7` ✓ `01MAA326BM3XVD8SYJH6X1CB11`, `irrelevance_8` ✓ `01MAA3284APR1T440ZPQA28ZXM`, `irrelevance_9` ✓ `01MAA32AA82BYKNNS3ZHQ9GBWB`

### `qwen3:14b` (27/30, 2026-12-20 @ `49985b259`)

- `simple_python`: `simple_python_0` ✓ `01MAA32G0QRFMP406988QNJ8D7`, `simple_python_1` ✓ `01MAA345HP6X265F49VQF4FMM0`, `simple_python_2` ✓ `01MAA34MSX2K3Z1J7A3FS0WP29`, `simple_python_3` ✓ `01MAA356KWWAKX1XJD074HP9T4`, `simple_python_4` ✓ `01MAA3608W8ZEDWA2T9RTJS7GX`, `simple_python_5` ✗ `01MAA37ERN5795Y3SPD7PGN8S3`, `simple_python_6` ✓ `01MAA3866AXD8FEBR1C3Q2EZ33`, `simple_python_7` ✓ `01MAA38YXBN2VGEMBH1WG38TCK`, `simple_python_8` ✓ `01MAA3996HWSPYATBCFYXR87DM`, `simple_python_9` ✓ `01MAA39M8RXVRJSJA34SE1D8BX`
- `multiple`: `multiple_0` ✗ `01MAA3A458NZVN1MSD5HZ66JH8`, `multiple_1` ✓ `01MAA3B51QMPRW7PVC4ZR3BT31`, `multiple_2` ✓ `01MAA3BJDCJW1Q1ZB2YDYQPZ1Q`, `multiple_3` ✓ `01MAA3BWAXWS029J20E0KYS3V7`, `multiple_4` ✓ `01MAA3CG1S0WTJEZ3S9YV4X0BQ`, `multiple_5` ✓ `01MAA3D8J3V8HF9HA6NS5H7GTH`, `multiple_6` ✓ `01MAA3DYWXK04NWX6Z6KJ48D8T`, `multiple_7` ✗ `01MAA3ESX4EVAQDQT4539PQRNA`, `multiple_8` ✓ `01MAA3FJVKPRWV3075BKH7R5NM`, `multiple_9` ✓ `01MAA3G27N33NXCRHNQWP1V8ME`
- `irrelevance`: `irrelevance_0` ✓ `01MAA3GJPZ88GW77WPDXY2B59V`, `irrelevance_1` ✓ `01MAA3GWBR519VTKQZJFBGTSQR`, `irrelevance_2` ✓ `01MAA3H4ZP0S2HESNDQBGB433N`, `irrelevance_3` ✓ `01MAA3HN8XF874R2JD5XTZJA02`, `irrelevance_4` ✓ `01MAA3HW2HHJ8FWNS1HKF5YBFX`, `irrelevance_5` ✓ `01MAA3J5NHBXG1CAJWD16YES0G`, `irrelevance_6` ✓ `01MAA3JEFD246K0X2DKKR75Q9K`, `irrelevance_7` ✓ `01MAA3JQQ3ZX7K74B28ASY17CT`, `irrelevance_8` ✓ `01MAA3K3EWMZXYTYWHSEY7ZP8P`, `irrelevance_9` ✓ `01MAA3KE4E7SEWB20GF00A8FV7`

## Reproducing

Run against a local Ollama server with the three models pulled:

```bash
bun run --cwd packages/benchmarks bench:bfcl --models qwen3:4b,gemma4:e4b,qwen3:14b --timeout-ms 90000
```

The runner verifies the vendored files against `packages/benchmarks/src/bfcl/vendor/data-checksums.txt` and writes its JSON receipt to `packages/benchmarks/results/bfcl-receipt.json`.
