# Set up Callisto for an agent

Callisto provides local MCP tools to a host such as Codex, Claude Code or
OpenCode. The host provides the model; Callisto does not need a separate model
API key. The runtimes and distribution are experimental.

With the website installer's Firefox/Zen runtime, agents use one `callisto` tool with `op`
and `args`; for example, `{"op":"pair"}` requests the pairing code.
[Compact tools](compact-tools.md) explains on-demand contracts and the full
named-tool compatibility mode used in detailed reference examples below.

## Choose a browser path

| Path | Browser and session | Setup |
| --- | --- | --- |
| Firefox or Zen bridge | Connects to an already open profile and can select an existing tab and its login | Rust bridge plus published extension |
| Chromium Mini | Starts a fresh isolated Chromium session by default | Node.js and Chrome/Chromium |
| Chromium via browse | Opens an agent-owned tab in a Chromium profile paired with browse | Mini plus browse CLI and its extension |
| Chromium direct CDP | Adopts a specified existing tab in an already debug-enabled local browser | Mini plus an explicit CDP endpoint and target ID |

The Firefox/Zen bridge defaults to synthetic DOM input. Optional trusted input
uses an explicit BiDi endpoint in a deliberately debug-enabled browser and obeys
the same extension sharing controls. The Chromium connected modes have different
capabilities and setup. See the detailed
[Firefox/Zen guide](../packages/firefox-rs/README.md) and [Mini guide](../packages/mini/README.md).
The Firefox/Zen extension targets Firefox 140+ and compatible Zen builds. Its
relay currently requires a Unix host; Windows is not supported.

## Install the Firefox/Zen bridge

First, install [Callisto Bridge from Mozilla Add-ons](https://addons.mozilla.org/en-US/firefox/addon/callisto/)
in Firefox 140+ or a compatible Zen build. The store add-on stays installed
across browser restarts. Temporary add-on
loading is only needed for development.

On Linux or macOS, install Git, Node.js 20+ and Rust/Cargo with a native linker.
Install your agent host separately. From the project where you use OpenCode:

```sh
curl -fsSL https://callisto.lothnic.dev/install.sh | bash -s -- --backend zen --host opencode
```

Use `--host codex` or `--host claude` for those CLIs. Omitting `--host` prints
configuration without editing the host. Any other MCP host that reads an
`mcpServers` list, such as Claude Desktop or Cursor, can use it. OpenCode registration applies to the
current project; its CLI must support `mcp add <name> -- <command...>`.
The source installer defaults to `zen`; `--backend firefox` uses the same bridge.
It fetches a pinned revision and builds only the chosen runtime. Windows is
not supported by this installer. Rust compilation can take several minutes.

The default Zen installation is `~/.local/share/callisto-zen`, or
`$XDG_DATA_HOME/callisto-zen` when set. The legacy Chromium installation at
`~/.local/share/callisto` is preserved. Existing destinations are refused;
set `CALLISTO_INSTALL_DIR` to a new path to install another copy. This is a
source installer, not an automatic updater.

After registration, restart the agent's MCP connection,
then follow [pairing](#pair-firefox-or-zen). The add-on and runtime are both required.
Verify that your agent can use `callisto` with `op: "capabilities"` and reports
`backend: "firefox-extension"` before requesting `op: "pair"`. Older runtimes
and full mode expose the equivalent `callisto_capabilities` and `callisto_pair`.

If an earlier installer configured isolated Chromium Mini, disable its old
MCP entry or explicitly ask the agent to use `callisto-zen`. Chromium Mini has
no pairing code for this extension. To install that backend intentionally,
use `--backend chromium`; it requires npm and a separate Chrome/Chromium browser.

### Updating

Full access needs the add-on from Mozilla Add-ons and the local runtime. From
add-on version 0.4.5 it comes with connecting; see
[Full browser control](full-browser-control.md) for earlier versions.

To install the updated runtime alongside an existing source installation:

```sh
curl -fsSL https://callisto.lothnic.dev/install.sh | CALLISTO_INSTALL_DIR="$HOME/.local/share/callisto-zen-0.4.5" bash -s -- --backend zen --host opencode
```

Run from your OpenCode project; the CLI registers `callisto-zen` using the
new path. Restart its MCP connection afterward. Other hosts can use their
printed registration command or the corresponding `--host` option.

## Build from a checkout

Install Git, Node.js 20+, npm, the selected browser, and Rust/Cargo for Firefox
or Zen. Install the Codex or Claude Code CLI if using the matching command
below. Clone the public repository and enter its root:

```sh
git clone https://github.com/Lothnic/Callisto.git
cd Callisto
```

Then build and register one backend:

```sh
bash scripts/install-local.sh zen codex
bash scripts/install-local.sh chromium codex
# Substitute claude or opencode for codex when using those hosts.
```

The command builds the chosen backend and registers a stable launcher for the
selected host. Restart the host's MCP servers to load its tools. For manual
configuration, use `node /absolute/path/to/callisto/scripts/callisto.mjs zen`
or `node /absolute/path/to/callisto/scripts/callisto.mjs chromium` as the stdio
command and arguments. The included OpenCode project configuration starts the
isolated Chromium backend. `bash scripts/install-local.sh zen opencode` adds Zen
to OpenCode for all projects; `opencode mcp list` shows the result.

For any other host, print the configuration and paste it into the host's MCP
settings:

```sh
node scripts/callisto.mjs setup zen json
```

Hosts can be used side by side. They share one local relay and one pairing, and
each has its own tab.

The website's `install.sh` builds the selected backend from a pinned source
revision; use a source checkout for later development changes.
The separate packaged installer and opt-in runtime updater require release assets that
have not yet been published; v0.1.0 is source-only. See
[installation and release tooling](development-installation.md).

## First trial

For a first trial, choose isolated Chromium and use a disposable browser
profile or test account. After restarting the host's MCP servers, ask your
agent: “Use Callisto to open https://example.com, take a snapshot, and tell me
the page heading.” Confirm that the response matches the page. This exercises
navigation and observation without submitting anything. If Chrome is not
discovered, set `CHROME_PATH` in the host's environment to your browser binary.

To finish, ask the agent to call `callisto_close`. For Firefox/Zen, you can
also click **Stop agent access** in the extension; this releases all tabs.
For a useful bug report, include your OS, browser and host versions, backend,
checkout commit (`git rev-parse --short HEAD`), steps, expected and actual
behavior, and any redacted error. Do not share pairing codes, cookies, private
page content or credentials. See the repository's [security policy](../SECURITY.md)
for reporting security problems privately.

## Pair Firefox or Zen

1. Install the [published add-on](published-extension.md). For development instead, open `about:debugging`
   in the existing browser, choose **This Firefox** →
   **Load Temporary Add-on**, and select
   `packages/firefox-rs/extension/manifest.json` from your checkout.
2. Ask the agent for the Callisto pairing code (`op: "pair"` in the compact
   interface). Open the Callisto extension popup,
   paste the pairing code into its box, and click **Connect and allow full access**. Treat the code
   as a secret; enter it only into the extension.
3. Confirm the permissions that the browser asks for. The toolbar badge shows
   **ALL**. Your agents can now use all website tabs, cookies, history,
   bookmarks and downloads. [Full browser control](full-browser-control.md)
   explains what that means and how to give less access.

Pairing and access are saved across MCP sessions and restarts. **Stop agent
access** ends the access until you allow it again. Built-in browser pages cannot
be used. A temporary add-on is removed when the browser exits.

In versions before 0.4.5, the button is **Connect runtime**. Then choose **Enable
full browser control**, or **Share this tab** on the page the agent should use.

### First trial in Zen

After pairing, ask the agent: “Use Callisto to open https://example.com and tell
me its page heading.” The expected heading is “Example Domain.” The agent opens
the page in a new tab.

## Optional Zen input and API inspection

Normal use needs no debugging endpoint. For native key defaults
and trusted input events, use a browser deliberately started with remote debugging,
then ask the same MCP client to call `callisto_input`:

```json
{"action":"enable","endpoint":"ws://127.0.0.1:9222/session"}
```

This binds input to the document of the agent's tab. **Stop agent access** revokes it;
failed actions are never replayed or silently retried with DOM input. If the
extension disconnects, explicitly enable trusted input again.
`callisto_input` with `action: "status"` reports the selected mode and connection.
The standalone `zen-bidi` launcher has its own detach controls and is separate
from this extension-owned mode. See the [advanced runtime guide](zen-advanced-runtime.md)
for endpoint ownership, recovery, tests and limits.

Choose **Enable network access** in the extension before using `callisto_network`.
A capture requires explicit exact origins. Compare observed requests, inspect
pagination hints and export an OpenAPI draft. Explicit replay allows GET/HEAD
only to the same origin as the agent's page, using its existing session; redirects,
request bodies and custom headers are refused.

`callisto_trace` records actions and optional private screenshots/DOM snapshots.
Failed actions retain available evidence. Cancelled actions report an unknown
outcome and missing evidence. These artifacts are not Playwright trace ZIPs or
benchmark scores. The [eval guide](../eval/README.md) explains export and explicit
task-specific coverage checks.

## Give and take control

Tell the agent which existing tab and task you intend, for example: “Use my open
application form tab and fill the address fields.” The tab retains its current
profile, container and login. Each MCP connection has its own tab ownership;
another session cannot select or close that owned tab. You can use other tabs
while an agent works; see [how that looks and its limits](full-browser-control.md#work-beside-your-agents). Browser access is powerful: the agent acts with the
page's account privileges. The extension's **Stop agent access** releases all agent
tabs; `callisto_close` releases the calling session's tab.

For a step only you should perform, the agent can call `callisto_handoff` with
`message` and an optional `timeout_ms` on the Firefox/Zen bridge or on Chromium in
connected mode. The older `prompt` argument remains accepted for compatibility. A
banner asks you to complete the step and click **Continue with agent**. The
agent should take a fresh snapshot afterward; confirmation does not establish
that the intended action succeeded. The banner waits 50 seconds by default. For a
longer wait, raise the host's own limit for tool calls first; in Codex, that is
`tool_timeout_sec` under `[mcp_servers.callisto-zen]`, which defaults to 60. See [browser data handling](browser-data.md).

## Troubleshooting

- **No pairing tool or code:** the compact interface uses `callisto` with
  `op: "pair"`. Ask the agent to check `op: "capabilities"`; full mode uses
  `callisto_capabilities`.
  The backend must be `firefox-extension`. Isolated Chromium Mini does not pair
  with the add-on. Register the Zen/Firefox bridge, select its MCP entry and
  restart the agent's MCP connection.
- **Runtime not connected:** confirm the bridge's MCP process is running, then
  enter its pairing code in the add-on and connect. After a restart, the add-on
  reconnects by itself.
- **Agents have no access:** open the Callisto popup and choose **Allow full
  access**, then confirm the permissions. This is needed once after an update from
  a version before 0.4.5, and after **Stop agent access**.
- **`approval_needed`:** you chose to decide about each site. Open the Callisto
  popup and choose **Allow** or **Refuse** for the site that it names.
- **The page does not allow add-ons:** Firefox-protected pages, including `addons.mozilla.org` and `about:` pages,
  remain inaccessible under default browser settings even with full control.
  Complete those steps yourself or use another supported browser automation path.
- **Newer buttons or tab actions missing:** install the current
  store add-on, update the local bridge and restart the MCP connection. An old
  runtime can expose an older tool schema even when the add-on has updated.
- **Installer says the destination exists:** it preserves existing installations.
  Set `CALLISTO_INSTALL_DIR` to a new directory, install there, register the new
  path and restart the MCP connection. See the [parallel-install example](#updating).
- **Some Zen tabs are missing:** Zen may omit inactive workspace tabs from its
  extension APIs. Open the workspace and list tabs again; full control cannot
  recover tab IDs the browser does not expose.
- **Development popup is blank in Zen Flatpak:** copy the entire extension
  directory into Downloads and load its `manifest.json`, rather than copying
  the manifest alone. Prefer the store add-on for normal use.

## Notes for host agents

The Firefox/Zen [tool interface](compact-tools.md) depends on the build and the
host. In compact mode, translate the native names below to `op` and put
their arguments in `args`. For example,
`callisto_snapshot` becomes `{"op":"snapshot","args":{"max_chars":6000}}`.
Use `{"op":"help","args":{"op":"run"}}` to load one operation contract.
Chromium Mini keeps its named tools.

- Call `callisto_capabilities` first and use the tools advertised by the
  selected backend. The interfaces and response shapes are not identical.
- Both backends expose `callisto_extract` and `callisto_run`, with the same
  declarative interface. `callisto_extract` takes a row selector and a field
  map and returns typed rows instead of a snapshot; optional `paginate` follows
  a next-page control and merges the pages. `limit` applies per page; `truncated`
  indicates omitted rows or a page cap reached while more pages remain. The
  pager must produce a stable, different set of selected rows within five
  seconds, so identical consecutive pages fail closed. Pagination clicks the
  specified control and may change the page. `callisto_run` executes up to 40
  dependent steps (navigate, click/fill by ref or exact role, press, scroll,
  wait, wait-for-text and extract) in one call. Both are driven by host-supplied
  selectors and refs, not arbitrary page JavaScript. Both are advertised by
  `callisto_capabilities` (`capabilities.run` / `capabilities.extract`).
  A Firefox/Zen bridge built from a checkout needs the add-on from the same
  checkout; reload it after upgrading.
- Both backends expose `callisto_find` and `callisto_scroll`. Firefox finds
  rendered DOM text, while Chromium searches its accessibility snapshot;
  Firefox scroll returns an action result with page feedback; observe again when
the next decision needs page content.
- For Firefox/Zen, navigate opens your own tab. To use a tab that the person has
  open, find it with `tabs_list` and choose it with `tab_select`. Respect
  ownership errors; do not close or take over another session's tab.
- Firefox/Zen snapshots support `revision`, stable `next_offset` continuation and
  `diff: true` against the previous same-scope capture. A new offset-zero capture
  refreshes refs; `live_changed` and `capture_truncated` are explicit. Mini uses
  `nextOffset`; do not interchange backend response fields.
- Firefox/Zen actions return what they changed in `page`, or the start of the new
  document after a navigation. Read it before taking another snapshot. Re-snapshot
  after stale-reference errors. Visible frames are part of the snapshot. Trusted
  Firefox/Zen input requires explicit `callisto_input` enablement. Use a screenshot or ask the user when a snapshot omits data.
- A cancelled or interrupted action may already have completed. Inspect the
  page before retrying. Use `callisto_handoff` for a user-controlled step and
  release control when finished.
- Never expose pairing codes or cookie values in logs or responses. Follow the
  user's authorization when reading or changing logged-in pages.

See [unreleased native runtime improvements](native-runtime-improvements.md) for
unified action fields, OpenCode selection and the new browser facilities.
