# Changelog

## 0.4.5

- Give agents full access when a person connects the add-on. There is no separate step to share a tab. The browser still asks the person to confirm the permissions once.
- Keep full access after the browser or the bridge restarts, and keep **Stop agent access** in force until the person allows access again.
- Leave existing pairings as they are: after the update, choose **Allow full access** once.
- Open a new tab when an agent without a tab navigates, instead of replacing the page that the person is on. Refuse a tab that another agent uses.
- Select, create and navigate tabs without taking the focus from the person's window. `tab_activate` and `window_create` still bring a window forward.
- Let agents work in tabs behind the one the person looks at, also several agents at once. Screenshots, waits and input work there. Before, each agent brought its own tab to the front.
- Put the tabs of each agent in a tab group with its name, such as `Callisto · codex`.
- Keep tabs and pop-up windows that an agent's page opens with the agent, behind the person's tab, and report them to the agent as `opened_tabs`.
- Add **Ask me before agents use a new site**, which is off at first. The question appears in the agent's chat when the host supports it, and otherwise in the popup. While it is on, agents cannot search history, bookmarks or downloads.
- Load a tab that the browser had unloaded when an agent selects it.
- Move single-tab sharing to **Limit agents to one tab** in the popup, and remove the page menu entry and its `menus` permission.
- Leave the title alone on a page that keeps rewriting it, such as one that keeps an unread count first. Before, the page and the `[Callisto]` marker rewrote the title without end, which hung the tab and could use all memory.
- Tell the agent that a frame is covered or moving when the last check runs out of time, instead of that the page did not respond.
- Share a new tab or window whose page finishes loading just after the first attempt, instead of failing with "Missing host permission for the tab".

## 0.4.0

- Generate native tools, compact help and composed action schemas from one operation registry; validate entire plans before dispatch.
- Select native tools automatically for OpenCode and preserve host-specific initialization instructions; keep explicit profile overrides.
- Add focused snapshots, independent scoped diffs, shorter document-safe refs, option labels, bounded waits and compact action feedback.
- Add lease-bound console/dialog controls, viewport sizing, richer screenshots and pixel comparisons, drag, page-provided WebMCP, trusted human recordings/demonstrations, and verified named tab handles.
- Add local Firefox/Zen correctness coverage.
- Work with the add-on published as 0.3.1: accept its step names, and refuse what it cannot do before the first step runs.
- Replace an older idle relay after an update, and tell the agent when another host keeps an older one running.
- Wait for a paired add-on after the relay starts, and repeat a command that arrives while it is still pairing.
- Keep runs, batches and handoffs under 60 seconds by default, the point where several hosts end a tool call.
- Register OpenCode with `setup`, print a configuration for any other MCP host, and replace an earlier Claude Code entry.
- Include visible frames in Firefox/Zen snapshots, also nested ones and those of other sites, and send each action to the frame of its ref.
- Read and use controls in closed shadow roots.
- Return what an action changed on the page, or the start of the new document, so that most actions need no snapshot afterwards.
- Leave out snapshot lines that only repeat the lines inside them.
- Read text inside web components with `read`, `find`, `wait_for` and `extract`.
- Keep a tab shared when a page does not load, and let the agent navigate again.
- Accept `actions` for the steps of a run, `id` for a tab and `duration` for a wait, and show the fields of common operations in the compact tool description.
- In Zen, share the right tab of a new window and stop waiting 30 seconds for a viewport reset that Zen never confirms.

## 0.3.1 and earlier

### Firefox and Zen runtime

- Add explicit background-window preparation, start-on-return, Pause, View and
  Take back under the shared-tab lease. Preserve the exact tab and document;
  refuse focus-changing agent operations. Initial user preparation may take focus.
- Verify a one-minute headful Zen X11 run alongside OS typing and media, with
  saved action traces and a disclosed high-rate typing control failure. Other
  desktops, inactive tabs and minimized windows remain unverified.

- Add request comparison, observed pagination/schema hints, draft OpenAPI export
  and explicit same-origin GET/HEAD replay using the shared page's session.
- Add optional trusted BiDi input under extension tab ownership and Stop sharing,
  including forms, runs, batches and extraction pagination.
- Preserve trusted mode across failures, invalidate revoked bindings and avoid
  replaying uncertain writes during recovery.
- Capture stable snapshot revisions and continuation, generic text and compact
  diffs with explicit changed-order and capture-limit metadata.
- Retain failed-action checkpoints and interrupted outcomes; inspect incomplete
  captures and enforce explicit benchmark field/screenshot requirements.
- Validate disposable Firefox and Zen workflows and real HAR parsing. A
  signed-in host now drives the local matched pilot.

### Host-agent evaluation

- Drive browser tasks through the installed, signed-in Codex host connected over
  native MCP tools. The host owns the model and conversation loop; the runtime
  needs no separate model API key.
- Retain host-reported usage, visible tool events and task-state checks. Leave
  subscription dollar charges unavailable when the host does not supply them.
- Reacquire the exact fixture tab and native input lease after navigation;
  WebDriver navigation alone does not establish the extension's active-tab lease.
  Add a Zen/Firefox regression without weakening runtime visibility checks.

### Alpha preparation and diagnostics

- Prepare a Linux x64 `v0.2.0-alpha.1` bundle with checksums, a local-directory
  installer and read-only `doctor` diagnostics. This build requires glibc 2.39.
- Validate persistent test profiles across cancellation, relay loss, extension
  updates, browser restart and lost tabs; Zen also covers a forced crash.
- Record real observation bytes and runtime measurements separately from model
  tokens and cost. Retain the failed provider preflight without scoring it as
  agent failure or reporting a browse comparison.
- Refine extension connection, permissions and recovery screens, including
  keyboard focus, explicit permission requests and layout at 200% zoom.

### Product

- **RFC 0006 — Callisto Browser (BrowserOS fork)** accepted: browser-first distribution
  on a Callisto-branded BrowserOS base (AGPL package boundary documented).
- New package `packages/callisto-browser/`: upstream sync, branding stubs, Linux build
  wrappers, stealth/ports docs. Mini/`run.sh` prefer `CALLISTO_BROWSER_PATH`.

