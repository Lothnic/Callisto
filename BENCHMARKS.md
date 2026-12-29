# Callisto benchmarks

Measurements are experimental, not a claim that Callisto is better than browse
or Playwright. The scripts, task outcomes, environments and limitations are kept
with the associated notes.

| Comparison | What it measures | Results |
| --- | --- | --- |
| [Pinned Callisto and Browse 0.1.1 screening](eval/reports/step5-2026-11-17/README.md) | Public reads, owned account writes and official WebArena Verified retrieval, 42 trials with GPT-6 Luna | Callisto 10/12, 6/6 and 3/3; Browse 12/12, 6/6 and 3/3; suites are not pooled |
| [GPT-6 Luna public-site pilot](eval/reports/luna-real-world-2026-11-17/README.md) | Current compact Zen and browse tab API, six goals twice per engine | Both 12/12 after uniform JSON-observation scoring correction; profile restart disclosed; token usage is not billed cost |
| [Compact Zen interface](eval/reports/compact-interface-2026-11-17/README.md) | Serialized catalog size and six public-site functional trials | 25 tools / 14,490 bytes to 1 / 940 bytes; 6/6 goals passed, no matched cost claim |
| [Public-site host-agent pilot](eval/reports/real-world-2026-11-16-run2/README.md) | Six public informational tasks, two repetitions per engine, fresh model conversations and real host usage | Both 12/12 after a documented date-format scoring correction; small sample, profile restart disclosed |
| [Codex host pilot](eval/reports/host-agent-2026-11-15/README.md) | Four local tasks through native Callisto or browse tools | Both 4/4; one paired trial. The [initial visibility refusal](eval/reports/host-agent-2026-11-15-initial/README.md) is kept |
| [Hy3 pilot](eval/reports/matched-agent-2026-11-15/README.md) | Attempted matched agent run with two providers | Blocked by HTTP 402; no comparison |
| [Observation sizes](eval/reports/observation-efficiency-2026-11-15/README.md) | Serialized response bytes and whether the requested item is present | Not model tokens or browse performance |
| Session recovery: [Zen](eval/reports/session-recovery-2026-11-15.json), [Firefox](eval/reports/session-recovery-firefox-2026-11-15.json) | Restart and recovery with dedicated persistent test profiles | Saved check results; not a browse comparison |
| [Runtime upgrade follow-up](research/2026-11-runtime-upgrade-comparison.md) | Same-origin frames, batching and bounded snapshots | Current exploratory run; small sample |
| [MCP vs browse](research/2026-11-callisto-mcp-vs-browse.md) | Scripted local interactions and public-page snapshots | Historical pre-upgrade baseline; small sample |
| [Connected Callisto vs browse](research/2026-11-connected-browse-repeated.md) | Scripted local tasks in the same paired browser | Three trials per case; two timer-dependent cases were unreliable |
| [Mini vs Playwright](research/2026-11-mini-playwright-fixture-benchmark.md) | Deterministic local fixture operations | Historical baseline; not an agent benchmark |
| [Local model-driven tests](research/2026-11-actionability-agent-comparison.md) | Three synthetic tasks under a shared action policy | Exploratory single trials |
| [Live-site agent tests](research/2026-11-live-browser-comparison.md) | Native page observations and generated answers | Inconclusive: model/provider limits |

## Reproduce the MCP comparison

From the repository root, install and build `packages/mini`, set `CHROME_PATH`
to a Chrome binary, and connect browse's extension. These scripts use the same
MCP client without a model API key:

```bash
npm --prefix packages/mini ci
npm --prefix packages/mini run build
CHROME_PATH=/path/to/chrome BROWSE_ACTION_TIMEOUT_MS=10000 \
  BENCH_OUTPUT=/tmp/callisto-mcp-results.json node eval/agent-comparison/mcp-compare.mjs
CHROME_PATH=/path/to/chrome BENCH_OUTPUT=/tmp/callisto-batching.json \
  node eval/agent-comparison/mcp-batching.mjs
CHROME_PATH=/path/to/chrome BENCH_OUTPUT=/tmp/callisto-live.json \
  node eval/agent-comparison/mcp-live.mjs
```

Set `BENCH_CALLISTO_CONNECTED=1` for the first command to use Callisto's
experimental connected mode against the same paired browser as browse. That
mode delegates navigation and input to browse's executor; it is not a comparison
of independent browser engines.

Set `CALLISTO_NO_SANDBOX=1` only if the environment requires it. The local
scripts create and delete their own browse sessions; the public-page script
uses the existing browser profile and public websites. See
[`eval/agent-comparison/`](eval/agent-comparison/) for other experiments.

A defensible comparison should identify browser and model versions, task set,
state, settings, failures, sample size and per-task results. Report model turns,
context cost and task success only when an actual agent was run. A scripted tool
call is not an agent task.
