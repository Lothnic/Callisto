# Full browser control

From add-on version 0.5.0, connecting the add-on gives your agents full access.
They can use all website tabs, and you do not share tabs one by one.

## Connect

1. Ask your agent for the Callisto pairing code.
2. Open the Callisto popup, paste the code and choose **Connect and allow full
   access**.
3. Confirm the permissions that the browser asks for. The toolbar badge changes
   to **ALL**.

Full access stays on after the browser, the add-on or the local runtime restarts.
**Stop agent access** ends it for every agent, also after a restart, until you
choose **Allow full access** again. The permissions themselves remain with the
add-on; remove them in the browser's add-on settings.

A misled agent can reach everything that you can: each site where you are signed
in, cookies, history, bookmarks and downloads. Web pages can contain text that
tries to mislead agents. Use a separate browser profile for work that must not
touch your accounts.

If you connected with an earlier version, choose **Allow full access** once after
the update. In versions 0.3.0 to 0.4.0, choose **Enable full browser control**
after connecting; those versions turn it off when the connection is lost.

## Give less access

Open **Limit agents to one tab** in the popup and choose **Share only this tab**.
Agents can then use that tab only. **Allow navigation** keeps it shared when it
opens another page. The choice holds until you allow full access again.
[Background work](background-work.md) also limits the agent to one tab, in a
separate window.

## What agents can do

- List tabs and windows exposed by the browser extension APIs.
- Open a page in a tab of their own. An agent that has no tab yet gets a new one
  when it navigates, so your page stays open.
- Activate existing tabs across windows, restore minimized windows and show
  hidden tabs when the browser exposes them. Pinned tabs can be selected.
- Select and attach to a website tab.
- Create tabs in a chosen window or create a new window. Website tabs are
  attached automatically in full mode; their default cookie session is inherited
  from the selected tab. Optional agent containers still use a separate login.
- Create blank tabs and load an HTTP(S) URL into them by ID.
- Read and act on the selected page. With no selected tab, page tools other than
  navigate use the tab you have open, unless another agent uses it.
- Transfer a tab from another agent session by selecting it. The previous
  session's lease is revoked before the new session receives page control.

Agents can switch the active tab of a window. They do not bring that window forward,
except to show a hidden tab or a minimized window, or with `tab_activate` and
`window_create`. Two agents that work in one window switch its tab back and
forth. Use [prepared background work](background-work.md) to keep an agent in a
separate, unfocused window.

Example calls:

```json
{"action":"tabs_list"}
{"action":"windows_list"}
{"action":"tab_select","tab_id":42}
{"action":"tab_create","url":"https://example.com","window_id":1}
{"action":"tab_create"}
{"action":"tab_navigate","tab_id":43,"url":"https://example.com"}
{"action":"tab_activate","tab_id":42}
```

These are `callisto_browser` arguments. `tab_select` attaches the page and returns
`shared:true`; `tab_activate` activates the tab, releases the
currently controlled one and returns `shared:false`.
Blank tabs return `shared:false` until navigated to an accessible website.
`callisto_status.fullAccess` reports whether the mode is active;
`callisto_capabilities.capabilities.fullBrowserControl` reports extension support.
Agents cannot enable the mode through a tool call; it is a user control.

## Browser limits

Firefox-protected pages such
as `about:addons` and addons.mozilla.org still cannot be read through content
scripts under default browser settings. `tab_activate` can focus such an existing
tab without claiming that its content is readable. Zen may omit inactive workspace
tabs from extension APIs; showing ordinary hidden tabs cannot reveal an ID that
the browser never exposes. Private windows follow the browser's extension-access
settings. Trusted native input still requires an explicitly configured debugging
endpoint, and network inspection keeps its separate permission and origin scope.

The full-mode integration checks use disposable Firefox and Zen profiles; unit
tests cover activation, ownership transfer and revocation races, and UI checks cover
permission denial and cancelling an in-progress grant. This is not a claim of
unrestricted access to privileged browser internals.
