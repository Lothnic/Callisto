import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { isPoint } from '../src/elements.js'
import { Mini } from '../src/index.js'

// --- unit (always run, no browser) ---

test('isPoint distinguishes coordinates from refs', () => {
  assert.equal(isPoint({ x: 1, y: 2 }), true)
  assert.equal(isPoint('ax-42'), false)
})

// --- browser smoke (opt-in: needs a local Chrome + network) ---

test('smoke: drive github.com', { skip: !process.env.CALLISTO_SMOKE }, async () => {
  const mini = await Mini.launch({ headless: true })
  try {
    await mini.goto('https://github.com', { waitUntil: 'load' })

    const before = await mini.screenshot()
    assert.ok(before.length > 0, 'first screenshot should have bytes')

    const snap = await mini.snapshot()
    assert.match(snap.url, /github\.com/)
    assert.ok(snap.title.length > 0)

    await mini.click({ x: 120, y: 30 })
    await mini.scroll(0, 600)

    const after = await mini.screenshot()
    assert.ok(after.length > 0, 'second screenshot should have bytes')
  } finally {
    await mini.close()
  }
})

test('smoke: a11y snapshot has refs and stable ids', { skip: !process.env.CALLISTO_SMOKE }, async () => {
  const mini = await Mini.launch({ headless: true })
  try {
    // data: URL keeps the test hermetic — a checkbox whose state we can toggle.
    const page =
      'data:text/html,' +
      encodeURIComponent(
        '<h1>Form</h1><label><input type="checkbox" id="c"> Subscribe</label>' +
          '<button onclick="document.getElementById(\'c\').checked=true">Set</button>',
      )
    await mini.goto(page, { waitUntil: 'load' })

    const snap1 = await mini.snapshot()
    // tree should carry at least one ref on the interactive nodes
    const refs1 = [...snap1.text.matchAll(/\[(ax-\d+)\]/g)].map((m) => m[1])
    assert.ok(refs1.length >= 2, `expected refs for checkbox+button, got:\n${snap1.text}`)
    assert.match(snap1.text, /checkbox/)
    assert.match(snap1.text, /button "Set"/)

    // toggle the checkbox by clicking "Set", re-snapshot, confirm refs are stable
    const setRef = snap1.text.split('\n').find((l) => /button "Set"/.test(l))!.match(/\[(ax-\d+)\]/)![1]
    await mini.click(setRef)

    const snap2 = await mini.snapshot()
    const refs2 = new Set([...snap2.text.matchAll(/\[(ax-\d+)\]/g)].map((m) => m[1]))
    // same DOM nodes -> same refs across the state change
    for (const r of refs1) assert.ok(refs2.has(r), `ref ${r} should survive re-snapshot`)
    assert.match(snap2.text, /checkbox.*\{checked\}|checkbox \{checked\}/)
  } finally {
    await mini.close()
  }
})

test('smoke: network capture and api reverse engineering', { skip: !process.env.CALLISTO_SMOKE }, async () => {
  const server = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(`
        <h1>API Test</h1>
        <script>
          async function runFetch() {
            await fetch("/api/search", {
              method: "POST",
              body: JSON.stringify({ query: "lasagna" }),
              headers: { "Content-Type": "application/json" }
            });
          }
        </script>
        <button id="btn" onclick="runFetch()">Trigger Fetch</button>
      `)
    } else if (req.url === '/api/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    } else {
      res.writeHead(404)
      res.end()
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as { port: number }
  const port = address.port

  const mini = await Mini.launch({ headless: true })
  try {
    await mini.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' })

    // Capture baseline (should be empty network log for XHR/Fetch)
    assert.equal(mini.network.recent(10).length, 0)

    const snap = await mini.snapshot()
    const btnRef = snap.text.split('\n').find((l) => /button "Trigger Fetch"/.test(l))!.match(/\[(ax-\d+)\]/)![1]
    await mini.click(btnRef)

    await new Promise((r) => setTimeout(r, 500))

    const reqs = mini.network.recent(10)

    const searchReq = reqs.find((r) => r.url.endsWith('/api/search'))
    assert.ok(searchReq, 'Should capture request to /api/search')
    assert.equal(searchReq.method, 'POST')
    assert.equal(searchReq.postData, '{"query":"lasagna"}')
  } finally {
    await mini.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

