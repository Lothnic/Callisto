# Vendored sources

`browse/` holds the extension source and the command-line tool source of [anomalyco/browse](https://github.com/anomalyco/browse) at commit `3fa986601245d4f2ef9e7260f00d9f4c5a92a3b2` (version 0.0.16). The files are unchanged copies. The project's tests, stress runs, release scripts, changelog and installers are left out; find them upstream at that commit. The upstream [MIT license and copyright notice](browse/LICENSE) remain in place. Upstream dependency and asset licenses require their own review before redistribution.

Callisto does not build or install any of this. Only the comparison benchmarks use the extension. To build it for them, run `bun install --frozen-lockfile && bun run build` in `browse/`. They load `browse/dist` unless `BROWSE_EXTENSION_PATH` points elsewhere.
