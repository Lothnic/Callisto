# Callisto and OpenCode Browse on new tasks, 30 December 2026

Callisto in Zen 1.28b (synthetic DOM input) against
[OpenCode Browse](https://github.com/anomalyco/browse) 0.5.3 in Chromium, the
release of the day before. Both were driven by Codex CLI 0.180.0 with
`gpt-6-luna` at high effort, one trial at a time, in alternating order. Per-run
numbers are in [summary.json](summary.json).

## New lookup tasks: 8 tasks, 2 rounds

The tasks and their answers were committed (`e4eac58`) before the first run.
This is the first and only comparison on them.

| | Callisto | Browse |
|---|---|---|
| Passed (right facts and an exact quote from the right page) | 11 of 16 | **13 of 16** |
| Facts right | 15 of 16 | 15 of 16 |
| Tool calls | **111** | 137 |
| Failed tool calls | **10** | 14 |
| Input tokens | **1,947,082** | 3,355,850 |
| Uncached input tokens | **237,629** | 343,037 |
| Output tokens | **14,507** | 28,422 |
| Median time | **39.2 s** | 53.8 s |

- Browse passed more runs. Callisto missed the exact quote twice on Can I use,
  because `read` could not see text inside web components.
- Both missed the exact quote in both rounds on Project Gutenberg.
- Each lost one run because Open Library did not load.

## Account writes: 3 tasks, 2 rounds

These tasks are known since November, so they are not held out.

| | Callisto, November | Callisto | Browse |
|---|---|---|---|
| Passed | 6 of 6 | 6 of 6 | 6 of 6 |
| Tool calls | 83 | 61 | **37** |
| Input tokens | 1,429,055 | **868,114** | 904,140 |
| Uncached input tokens | 218,943 | **70,541** | 95,214 |
| Median time | 57.7 s | 44.0 s | **41.1 s** |

## After fixing what the runs showed

The same tasks again with Callisto only (`a0506c0`). This is a development
check: the tasks were known by then, and these numbers do not replace the ones
above.

| | Lookups before | after | Account before | after |
|---|---|---|---|---|
| Passed | 11 of 16 | 11 of 16 | 6 of 6 | 6 of 6 |
| Facts right | 15 of 16 | 14 of 16 | | |
| Tool calls | 111 | 97 | 61 | 47 |
| Uncached input tokens | 237,629 | 183,650 | 70,541 | 47,207 |

The fixes made Callisto cheaper but did not raise the pass count. Open Library
did not load in either round, which cost two runs. The other three failures had
the right facts but a quote joined from separate passages. The two suites ran at
the same time, so their times are not compared.

The Open Library runs also showed that Callisto stopped sharing a tab after a
failed page load. That is fixed in a later commit, with tests in Firefox and Zen.

## What this does not show

- Eight lookups and three account tasks with one model are a small sample. The
  difference between 11 and 13 passes is within what chance can produce.
- The products run in different browsers. This compares products, not protocols.
- Frames, downloads, long sessions and trusted input were not compared.
- The test profile grants website access in advance.
- No claim that Callisto is the best browser tool follows from this.

## Run it again

```sh
BENCH_TASK_SET=heldout BENCH_HOST_MODEL=gpt-6-luna BENCH_HOST_EFFORT=high \
BENCH_HOST_INTERFACE=default BENCH_ZEN_TOOL_PROFILE=compact \
BROWSE_BINARY=/path/to/browse BROWSE_EXTENSION_PATH=/path/to/extension \
BENCH_OUTPUT_DIR=/tmp/new-run xvfb-run -a node eval/agent-comparison/real-world-agent.mjs
```

These tasks now count as development tasks. A new claim needs new ones.
