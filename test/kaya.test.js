import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportHtml, inlineAssets } from '../src/export.js';
import { historyPath, keyFor, serverLogPath, urlKeyFor } from '../src/registry.js';
import { KayaReviewServer } from '../src/server.js';
import { browserCommand } from '../src/mermaid.js';

const activeServers = [];
const tempDirs = [];
// Keep every test that does not name its own state folder away from the real
// home folder, now that it is Kaya's default.
const defaultTestState = mkdtempSync(join(tmpdir(), 'kaya-test-state-'));
process.env.KAYA_STATE_DIR = defaultTestState;
afterAll(() => rmSync(defaultTestState, { recursive: true, force: true }));

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map((server) => server.close()));
  tempDirs.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

function fixture(content = '<!doctype html><html><body><main><h1>Hello Kaya</h1></main></body></html>') {
  const directory = mkdtempSync(join(tmpdir(), 'kaya-test-'));
  tempDirs.push(directory);
  const file = join(directory, 'artifact.html');
  writeFileSync(file, content);
  return { directory, file };
}

describe('Kaya HTTP review server', () => {
  it('serves the artifact with the injected overlay and sibling assets', async () => {
    const { directory, file } = fixture();
    writeFileSync(join(directory, 'note.txt'), 'sibling asset');
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const page = await fetch(server.address());
    const asset = await fetch(`${server.address()}note.txt`);
    expect(page.status).toBe(200);
    const pageText = await page.text();
    expect(pageText).toContain('Multimode Kaya Editor');
    expect(pageText).toContain('#c75b3f');
    expect(pageText).toContain('rel="icon"');
    expect((await asset.text())).toBe('sibling asset');
  });

  it('serves Mermaid containers with the pinned real runtime', async () => {
    const { file } = fixture('<!doctype html><html><body><div class="mermaid">flowchart TD\nA[Start] --> B[Finish]</div></body></html>');
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const page = await (await fetch(server.address())).text();
    expect(page).toContain('data-kaya-mermaid-runtime="11.15.0"');
    expect(page).toContain('data-kaya-mermaid-init="11.15.0"');
    expect(page).toContain('mermaid.run');
  });

  it('long-polls until feedback arrives and preserves raw text', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const polling = fetch(`${server.address()}__kaya/poll?agent_reply=${encodeURIComponent('I am ready')}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const feedback = await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'Make the title warmer', tag: 'change', selector: 'h1' }] })
    });
    expect(feedback.status).toBe(202);
    const pollText = await (await polling).text();
    expect(pollText).toContain('[change] h1');
    expect(pollText).toContain('Make the title warmer');
    expect(pollText).toContain('session_ended: false');
    expect((await (await fetch(`${server.address()}__kaya/state`)).json()).agentReply).toBe('I am ready');
  });

  it('returns a detectable ended marker when the session ends', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    await fetch(`${server.address()}__kaya/end`, { method: 'POST' });
    const response = await fetch(`${server.address()}__kaya/poll`);
    expect(await response.text()).toContain('session_ended: true');
  });

  it('regression: a batch with one malformed item is rejected atomically, nothing persisted', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const feedback = await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'good note one' }, { text: '   ' }, { text: 'good note three' }] })
    });
    expect(feedback.status).toBe(400);
    const state = await (await fetch(`${server.address()}__kaya/state`)).json();
    expect(state.history).toEqual([]); // the whole batch was rejected, not just the bad item
  });

  it('folds Send & End into one atomic request: items land and the session ends together', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const feedback = await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'one last note' }], endSession: true })
    });
    expect(feedback.status).toBe(202);
    expect((await feedback.json()).ended).toBe(true);
    const state = await (await fetch(`${server.address()}__kaya/state`)).json();
    expect(state.ended).toBe(true);
    expect(state.history.map((h) => h.text)).toEqual(['one last note']);
  });

  it('regression: a multi-item batch is numbered so the agent cannot answer only the first', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'first note' }, { text: 'second note' }, { text: 'third note' }] })
    });
    const pollText = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(pollText).toContain('[item 1/3]');
    expect(pollText).toContain('[item 2/3]');
    expect(pollText).toContain('[item 3/3]');
    expect(pollText).toContain('first note');
    expect(pollText).toContain('second note');
    expect(pollText).toContain('third note');
    // a single-item batch is not cluttered with a redundant "[item 1/1]" marker
    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'lone note' }] })
    });
    const single = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(single).not.toContain('[item 1/1]');
  });

  it('regression: every delivered poll carries a next_step instructing the agent to reply through Kaya, not elsewhere', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'one note' }] })
    });
    const pollText = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(pollText).toContain('next_step:');
    expect(pollText).toContain('Do not answer outside Kaya while this review is open');

    // no next_step once the session has ended - there is nowhere left to reply into
    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'final note' }], endSession: true })
    });
    const endedPoll = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(endedPoll).not.toContain('next_step:');
  });

  it('reports agent presence so the reviewer can tell listening apart from nobody home', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const state = async () => (await (await fetch(`${server.address()}__kaya/state?client=c1`)).json()).presence;
    expect(await state()).toBe('waiting');          // nothing has ever polled

    const polling = fetch(`${server.address()}__kaya/poll`);
    await new Promise((r) => setTimeout(r, 40));
    expect(await state()).toBe('listening');        // a poll is attached

    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'a note' }] })
    });
    await polling;
    expect(await state()).toBe('working');          // took the feedback, gone to act
  });

  it('regression: a closed review window wakes the poll instead of hanging on a dead tab', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    // a browser was here, then stopped heartbeating
    await fetch(`${server.address()}__kaya/state?client=c1`);
    server.lastClientAt = Date.now() - 60000;
    server.clients.clear();

    const polling = fetch(`${server.address()}__kaya/poll`);
    await new Promise((r) => setTimeout(r, 40));
    server.sweepClients();
    const text = await (await polling).text();
    expect(text).toContain('browser_disconnected: true');
    expect(text).toContain('Ask the user whether to reopen it or end it');
    expect(text).toContain('session_ended: false');   // disconnected is NOT ended

    // and a re-poll answers at once rather than hanging again
    expect(await (await fetch(`${server.address()}__kaya/poll`)).text()).toContain('browser_disconnected: true');
  });

  it('a reload inside the grace period is not treated as a disconnect', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    await fetch(`${server.address()}__kaya/state?client=c1`);
    server.clients.clear();            // mid-reload: heartbeat gone, but only just
    server.sweepClients();
    expect(server.disconnected).toBe(false);
  });

  // Reproduced 26 Nov 2026: a background poll ended 16s after the tab closed, a
  // re-poll answered "disconnected" at once while it stayed closed, and a note sent
  // after the tab came back sat unread under "No agent listening" until the agent
  // happened to poll again. --keep-waiting keeps that listener attached.
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const pending = (promise, ms = 120) => Promise.race([promise, pause(ms).then(() => 'still waiting')]);
  const presenceOf = async (server) => (await (await fetch(`${server.address()}__kaya/state`)).json()).presence;
  const sendNote = (server, text) => fetch(`${server.address()}__kaya/feedback`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ text }] }),
  });
  function tabGone(server) {
    server.lastClientAt = Date.now() - 60000;
    server.clients.clear();
    server.sweepClients();
  }

  it('regression: a keep-waiting poll stays attached through a closed tab and gets notes sent after it comes back', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    await fetch(`${server.address()}__kaya/state?client=c1`);   // the review tab is open
    const polling = fetch(`${server.address()}__kaya/poll?format=json&keep_waiting=1`).then((r) => r.json());
    await pause(40);
    tabGone(server);                                           // closed, past the grace period
    expect(server.disconnected).toBe(true);
    expect(await pending(polling)).toBe('still waiting');      // a plain poll would have returned here
    expect(await presenceOf(server)).toBe('listening');        // and the reviewer sees it is still there

    await fetch(`${server.address()}__kaya/state?client=c2`);   // the reviewer reopens the page
    expect(server.disconnected).toBe(false);
    await sendNote(server, 'sent after coming back');
    const d = await polling;
    expect(d.feedback.map((f) => f.note)).toEqual(['sent after coming back']);
    expect(d.disconnected).toBe(false);
  });

  it('a keep-waiting poll started while no tab is open waits; a plain poll still answers disconnected at once', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    await fetch(`${server.address()}__kaya/state?client=c1`);
    tabGone(server);
    expect(server.disconnected).toBe(true);

    // default unchanged: no option, no wait
    const plain = await (await fetch(`${server.address()}__kaya/poll?format=json`)).json();
    expect(plain.disconnected).toBe(true);
    expect(plain.feedback).toEqual([]);

    const polling = fetch(`${server.address()}__kaya/poll?format=json&keep_waiting=1`).then((r) => r.json());
    expect(await pending(polling)).toBe('still waiting');
    tabGone(server);                                           // further sweeps leave it attached too
    expect(await pending(polling)).toBe('still waiting');

    await fetch(`${server.address()}__kaya/state?client=c2`);
    await sendNote(server, 'first note after reopening');
    const d = await polling;
    expect(d.feedback.map((f) => f.note)).toEqual(['first note after reopening']);
  });

  it('without --keep-waiting a closed tab still releases the poll (default unchanged)', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    await fetch(`${server.address()}__kaya/state?client=c1`);
    const polling = fetch(`${server.address()}__kaya/poll?format=json`).then((r) => r.json());
    await pause(40);
    tabGone(server);
    const d = await polling;
    expect(d.disconnected).toBe(true);
    expect(await presenceOf(server)).not.toBe('listening');
  });

  it('passes a DOM snapshot by path, never inlined into the poll output', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const marker = 'UNIQUE-SNAPSHOT-CONTENT-MARKER';
    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'a note' }], snapshot: `<!doctype html><html><body>${marker}</body></html>` })
    });
    const pollText = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(pollText).toContain('dom_snapshot: ');
    // the point of a path: a full DOM inlined here would bury the feedback
    expect(pollText).not.toContain(marker);
    const path = pollText.match(/dom_snapshot: (\S+)/)[1];
    expect(readFileSync(path, 'utf8')).toContain(marker);
  });

  it('a note without a snapshot is delivered with no dom_snapshot line', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'no snapshot here' }] })
    });
    const pollText = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(pollText).toContain('no snapshot here');
    expect(pollText).not.toContain('dom_snapshot:');
  });

  it('stores a pasted image and hands the agent a local path to open', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';
    const attached = await fetch(`${server.address()}__kaya/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mime: 'image/png', name: 'shot.png', data: png })
    });
    expect(attached.status).toBe(201);
    const { path } = await attached.json();
    expect(readFileSync(path).length).toBeGreaterThan(0);

    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'looks like this', attachments: [{ path }] }] })
    });
    const pollText = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(pollText).toContain('attached (open these):');
    expect(pollText).toContain(path);
  });

  it('refuses attachment types that are not images', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    for (const mime of ['application/x-sh', 'text/html', 'application/octet-stream']) {
      const response = await fetch(`${server.address()}__kaya/attach`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mime, data: Buffer.from('payload').toString('base64') })
      });
      expect(response.status).toBe(400);
    }
  });

  it('regression: held never counts notes that were delivered in the same response', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    // a heartbeat reporting two notes typed but not yet sent, then the send itself
    await fetch(`${server.address()}__kaya/state?client=c1&staged=2`);
    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'note one' }, { text: 'note two' }], client: 'c1' })
    });
    const pollText = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(pollText).toContain('note one');
    expect(pollText).toContain('note two');
    // the client's heartbeat lags a send by up to 1.2s, so this used to report
    // the very notes it was delivering as still unsent
    expect(pollText).not.toContain('held:');
  });

  it('still reports genuinely unsent notes as held', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    // two tabs: c1 sends its batch, c2 still has three notes typed and unsent
    await fetch(`${server.address()}__kaya/state?client=c1&staged=1`);
    await fetch(`${server.address()}__kaya/state?client=c2&staged=3`);
    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'from tab one' }], client: 'c1' })
    });
    const next = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(next).toContain('from tab one');
    expect(next).toContain('held: 3 staged');   // c2's notes are genuinely unsent
  });

  it('regression: each snapshot gets its own path so a later batch cannot overwrite it', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const send = async (note, snapshot) => {
      await fetch(`${server.address()}__kaya/feedback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: note }], snapshot })
      });
      return (await (await fetch(`${server.address()}__kaya/poll`)).text()).match(/dom_snapshot: (\S+)/)[1];
    };
    const first = await send('one', '<html>FIRST STATE</html>');
    const second = await send('two', '<html>SECOND STATE</html>');
    expect(first).not.toBe(second);
    // the first path must still resolve to what it captured, not the newer page
    expect(readFileSync(first, 'utf8')).toContain('FIRST STATE');
    expect(readFileSync(second, 'utf8')).toContain('SECOND STATE');
  });

  it('regression: a poll whose client died never swallows the next batch', async () => {
    // A killed poll used to stay registered for up to 25s; notes arriving then
    // were delivered into its closed connection and no live poll ever saw them.
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const dead = new AbortController();
    fetch(`${server.address()}__kaya/poll?format=json`, { signal: dead.signal }).catch(() => {});
    await new Promise((r) => setTimeout(r, 80));
    dead.abort();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.waiters.size).toBe(0);                 // no ghost listener, and no false "Agent listening"
    await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'sent after the poll died' }] })
    });
    expect(server.queue.length).toBe(1);
    const d = await (await fetch(`${server.address()}__kaya/poll?format=json`)).json();
    expect(d.feedback.map((f) => f.note)).toEqual(['sent after the poll died']);
  });

  it('a bare Send & End with nothing queued still ends the session', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();

    const feedback = await fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [], endSession: true })
    });
    expect(feedback.status).toBe(202);
    expect((await (await fetch(`${server.address()}__kaya/state`)).json()).ended).toBe(true);
  });
});

describe('Kaya offline export', () => {
  it('inlines local assets, removes network dependencies, and pre-renders Mermaid', async () => {
    const { directory, file } = fixture(`<!doctype html><html><head><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/daisyui@5.5.19/daisyui.css"><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/daisyui@5.5.19/themes.css"><script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4.2.4/dist/index.global.js"></script><script src="https://cdn.jsdelivr.net/npm/mermaid@11.15.0/dist/mermaid.min.js"></script></head><body><img src="images/pixel.png"><div class="mermaid">flowchart TD\nA[Start] --> B[Finish]</div></body></html>`);
    const styles = join(directory, 'styles.css');
    writeFileSync(styles, '.hero{background:url("images/pixel.png")}');
    const imageDirectory = join(directory, 'images');
    mkdirSync(imageDirectory);
    writeFileSync(join(imageDirectory, 'pixel.png'), Buffer.from('not-a-real-png'));
    const html = readFileSync(file, 'utf8').replace('styles/site.css', 'styles.css');
    writeFileSync(file, html);

    const output = await inlineAssets(html, file);
    expect(output).toContain('data:image/png;base64,');
    expect(output).toContain('data-kaya-vendor="daisyui"');
    expect(output).toContain('--color-primary');
    expect(output).toContain('data-kaya-vendor="themes"');
    expect(output).toContain('data-kaya-vendor="tailwind"');
    expect(output).toContain('4.2.4');
    expect(output).toContain('<svg');
    expect(output).toContain('marker-end=');
    expect(output).toMatch(/\.node rect[^{]*\{fill:#ECECFF/i);   // Mermaid's default light theme
    expect(output).not.toContain('cdn.jsdelivr.net');
    expect(output).not.toContain('src="images/pixel.png"');
    expect(output).not.toMatch(/\b(?:src|href)=["']https?:/i);
    expect(output).not.toMatch(/url\(["']?https?:/i);
    expect(Buffer.byteLength(output)).toBeLessThan(2 * 1024 * 1024);
    expect(output).not.toContain('@font-face');

    const outFile = join(directory, 'offline.html');
    expect(await exportHtml(file, outFile)).toBe(outFile);
    expect(readFileSync(outFile, 'utf8')).toContain('data-kaya-vendor="daisyui"');
  }, 30000);

  it("regression: a Markdown export draws Mermaid in the dark theme of Kaya's dark Markdown page", async () => {
    // Exporting a Markdown file from the review menu drew Mermaid in the default light
    // theme: near-black lines and labels on the page's #131313 code panel.
    const { directory } = fixture();
    const file = join(directory, 'spec.md');
    writeFileSync(file, '# Spec\n\n```mermaid\nflowchart TD\nA[Start] --> B[Finish]\n```\n');
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const exported = await (await fetch(`${server.address()}__kaya/export`)).text();
    expect(exported).toMatch(/\.node rect[^{]*\{fill:#1f2020/i);   // Mermaid's dark theme node fill
  }, 30000);

  it('exports a Markdown file as rendered HTML with diagrams, not raw Markdown', async () => {
    // Regression: `kaya export spec.md` wrote the raw Markdown source. It must now
    // convert through the same path as the review page's Export button.
    const { directory } = fixture();
    const file = join(directory, 'spec.md');
    writeFileSync(file, '# Spec\n\n## Must do\n\n- Ship the thing\n\n```mermaid\nflowchart TD\nA[Start] --> B[Finish]\n```\n');
    const outFile = join(directory, 'spec.offline.html');
    expect(await exportHtml(file, outFile)).toBe(outFile);
    const output = readFileSync(outFile, 'utf8');
    expect(output).toContain('<main class="kaya-md">');
    expect(output).toContain('<h1>Spec</h1>');
    expect(output).toContain('<li>Ship the thing</li>');
    expect(output).not.toContain('## Must do');
    expect(output).not.toContain('```mermaid');
    expect(output).toContain('<svg');                  // diagram pre-rendered
    expect(output).toMatch(/\.node rect[^{]*\{fill:#1f2020/i);   // dark Markdown page theme
    expect(output).not.toMatch(/\b(?:src|href)=["']https?:/i);
  }, 30000);

  it('names a Markdown export like the review page Export button when no output path is given', async () => {
    const { directory } = fixture();
    const md = join(directory, 'spec.md');
    const markdown = join(directory, 'notes.markdown');
    writeFileSync(md, '# Spec\n\n- Ship the thing\n');
    writeFileSync(markdown, '# Notes\n\n- Ship the thing\n');

    expect(await exportHtml(md)).toBe(join(directory, 'spec.offline.html'));
    expect(readFileSync(join(directory, 'spec.offline.html'), 'utf8')).toContain('<h1>Spec</h1>');
    expect(await exportHtml(markdown)).toBe(join(directory, 'notes.offline.html'));
    expect(readFileSync(join(directory, 'notes.offline.html'), 'utf8')).toContain('<h1>Notes</h1>');

    const server = new KayaReviewServer(md);
    activeServers.push(server);
    await server.start();
    const response = await fetch(`${server.address()}__kaya/export`);
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="spec.offline.html"');
  }, 30000);
});

describe('staged annotations survive reload', () => {
  it('scopes the sessionStorage drawer per reviewed file', async () => {
    const { overlayMarkup } = await import('../src/overlay.js');
    const a = overlayMarkup('/tmp/one.html');
    const b = overlayMarkup('/tmp/two.html');
    const keyOf = (html) => html.match(/kaya:staged:'\s*\+\s*'([^']+)'/)?.[1]
      ?? html.match(/'kaya:staged:'\s*\+\s*'([^']*)'/)?.[1];
    const ka = keyOf(a), kb = keyOf(b);
    expect(ka).toBeTruthy();
    expect(kb).toBeTruthy();
    expect(ka).not.toBe(kb);                       // different files -> different drawers
    expect(a).not.toContain('__KAYA_SESSION_KEY__'); // placeholder actually substituted
    expect(overlayMarkup('/tmp/one.html')).toContain(ka); // stable across calls
  });

  it('wires save and restore around the queue', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain('function saveStage');
    expect(OVERLAY_SCRIPT).toContain('function loadStage');
    // every queue mutation funnels through renderPending, so saving there covers all paths
    expect(OVERLAY_SCRIPT).toMatch(/function renderPending\(\)\{\s*saveStage\(\);/);
    expect(OVERLAY_SCRIPT).toContain("items:items, endSession: !!endAfter");
    expect(OVERLAY_SCRIPT).toContain('beforeunload');
    expect(new Function(OVERLAY_SCRIPT)).toBeTruthy(); // client script parses
  });
});

describe('held sessions + declarative asks', () => {
  it('AC5/AC6: asks hydrate from markup, and a document without them is inert', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    // AC5 - the ask contract
    expect(OVERLAY_SCRIPT).toContain('data-kaya-ask');
    expect(OVERLAY_SCRIPT).toContain('data-kaya-options');
    expect(OVERLAY_SCRIPT).toContain("'[ask] ' + id + ' = ' + value");
    // replace-not-append when the same question is answered twice
    expect(OVERLAY_SCRIPT).toMatch(/askId===id\) state\.queued\.splice\(i,1\)/);
    // AC6 - hydration is driven purely by the selector, so no markup == no work
    expect(OVERLAY_SCRIPT).toContain("querySelectorAll('[data-kaya-ask]')");
    expect(new Function(OVERLAY_SCRIPT)).toBeTruthy();
  });

  it('AC1: state payload keeps every prior field and adds staged/endedBy', async () => {
    const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    const line = src.split('\n').find((l) => l.includes('agentReply: this.agentReply'));
    expect(line).toBeTruthy();
    for (const field of ['agentReply', 'ended', 'queued', 'clients', 'primary', 'history', 'fileMtime']) {
      expect(line).toContain(`${field}:`);          // nothing removed
    }
    expect(line).toContain('staged: this.stagedCount()');
    expect(line).toContain('endedBy: this.endedBy');
  });

  it('AC2/AC3: held line is emitted only when staged, and after session_ended', async () => {
    // Asserted on real output: this used to grep the source for a variable name,
    // which broke on a pure refactor while the behaviour was unchanged.
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const deliver = async (staged) => {
      await fetch(`${server.address()}__kaya/state?client=c2&staged=${staged}`);
      await fetch(`${server.address()}__kaya/feedback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: 'a note' }], client: 'c1' })
      });
      return (await fetch(`${server.address()}__kaya/poll`)).text();
    };
    expect(await deliver(0)).not.toContain('held:');
    const withHeld = await deliver(2);
    expect(withHeld).toContain('held: 2 staged');
    expect(withHeld.indexOf('session_ended:')).toBeLessThan(withHeld.indexOf('held:'));
  });

  it('AC4: user-ended sessions refuse a plain reopen, agent-ended do not', async () => {
    // Exercised through the real binary against a registered server. This used
    // to grep the source for variable names - which is how the original bug, an
    // unparsed Response read as endedBy, shipped once (2026-08-22).
    const { startKayaServer } = await import('../src/server.js');
    const { file } = fixture();
    const server = await startKayaServer(file);
    activeServers.push(server);

    await fetch(`${server.address()}__kaya/end?by=user`, { method: 'POST' });
    const refused = await kaya(['open', file, '--no-open']);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain('code: USER_ENDED');
    expect(refused.stdout).toContain('--reopen');

    const resumed = await kaya(['open', file, '--no-open', '--reopen']);
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain(server.address());   // same server, same URL

    await fetch(`${server.address()}__kaya/end?by=agent`, { method: 'POST' });
    const agentEnded = await kaya(['open', file, '--no-open']);
    expect(agentEnded.code).toBe(0);                       // an agent's own end never locks the user out

    const overlay = readFileSync(new URL('../src/overlay.js', import.meta.url), 'utf8');
    expect(overlay).toContain('/end?by=user');             // browser ends are labelled
  });
});

describe('self-validating anchors', () => {
  it('AC1/AC6: element notes carry a fingerprint, non-element notes do not', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain('anchorText:anchorTextOf(el)');
    expect(OVERLAY_SCRIPT).toMatch(/anchorHash:ctx\.anchorText\?hashText\(ctx\.anchorText\):null/);
    // notes with no anchorHash short-circuit to ok and are never prefixed
    expect(OVERLAY_SCRIPT).toMatch(/if\(!it\.anchorHash\)\{[^}]*anchorState='ok'/);
  });

  it('AC2/AC3: matching fingerprint is ok, changed content is stale and prefixed', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toMatch(/hashText\(anchorTextOf\(el\)\)===it\.anchorHash \? 'ok' : 'stale'/);
    expect(OVERLAY_SCRIPT).toContain("it.anchorState==='stale' ? '[stale] '+it.agentText : it.agentText");
  });

  it('AC4/AC5: re-anchors on a unique text match, stays stale when ambiguous', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    // exactly one hit re-anchors; anything else returns null -> stale
    expect(OVERLAY_SCRIPT).toContain('return hits.length===1 ? hits[0] : null;');
    expect(OVERLAY_SCRIPT).toMatch(/if\(moved\)\{ it\.selector=selectorFor\(moved\); next='moved'; \}/);
    // deepest match wins: ancestors already collected are dropped
    expect(OVERLAY_SCRIPT).toContain('if(hits[k].contains(el)) hits.splice(k,1)');
    expect(new Function(OVERLAY_SCRIPT)).toBeTruthy();
  });

  it('AC7: the default suite never invokes lavish and needs no network', async () => {
    const parity = readFileSync(new URL('./parity.mjs', import.meta.url), 'utf8');
    expect(parity).toContain("process.env.KAYA_PARITY !== '1'");   // opt-in gate
    // and nothing in src/ reaches for it
    const overlay = readFileSync(new URL('../src/overlay.js', import.meta.url), 'utf8');
    const cli = readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8');
    const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    for (const src of [overlay, cli, server]) expect(src).not.toMatch(/lavish/i);
  });
});

describe('visual review: overflow, zoom, svg annotation', () => {
  it('AC1: only page-level overflow counts; deliberately scrollable boxes are exempt', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain('html.scrollWidth > window.innerWidth + 1');
    // an overflow-x:auto container is correct, not a defect
    expect(OVERLAY_SCRIPT).toMatch(/if\(ox==='auto'\|\|ox==='scroll'\) continue;/);
    expect(OVERLAY_SCRIPT).toContain('if(scrollableAncestor(el)) continue;');
  });

  it('AC2: overflow findings are never sent to the agent', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    const check = OVERLAY_SCRIPT.slice(OVERLAY_SCRIPT.indexOf('function checkOverflow'),
                                       OVERLAY_SCRIPT.indexOf('function cycleOverflow'));
    expect(check).not.toContain('/feedback');
    expect(check).not.toContain('addQueued');
  });

  it('regression: the layout-issue marker lands where the target settles after a smooth scroll', async () => {
    // Reproduced on Kaya 0.4.3: on a long page the smooth scroll took about 1.5s,
    // the marker was placed on a 320ms timer, and it was left ~9,600px from the
    // element it was pointing at.
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    const cycle = OVERLAY_SCRIPT.slice(OVERLAY_SCRIPT.indexOf('function cycleOverflow'), OVERLAY_SCRIPT.indexOf('function reduceMotion'));
    expect(cycle).not.toMatch(/setTimeout\(function\(\)\{ placeHl/);
    expect(cycle).toContain('revealMarker(el);');
    expect(cycle).toContain('requestAnimationFrame(frame)');
    expect(cycle).toContain('if(at!==last){ last=at; stillSince=now; }');    // follows until the target holds still
    expect(cycle).toContain('if(run!==revealRun) return;');                 // a newer jump replaces an older one
    expect(new Function(OVERLAY_SCRIPT)).toBeTruthy();
  });

  it('AC5: SVG selectors preserve tag case and use classList, never className', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain('isSvg(cur) ? cur.tagName : cur.tagName.toLowerCase()');
    const sel = OVERLAY_SCRIPT.slice(OVERLAY_SCRIPT.indexOf('function selectorFor'),
                                     OVERLAY_SCRIPT.indexOf('function svgTarget'));
    expect(sel).not.toMatch(/\.className/);      // SVGAnimatedString trap
    expect(sel).toContain('cur.classList');
  });

  it('regression: lightbox is mounted after its declaration, not before', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    // Appending `lb` above `const lb = ...` threw a TDZ ReferenceError that killed
    // the whole overlay (2026-08-22). Only a real browser caught it.
    expect(OVERLAY_SCRIPT.indexOf("const lb=document.createElement"))
      .toBeLessThan(OVERLAY_SCRIPT.indexOf('root.appendChild(lb)'));
    expect(new Function(OVERLAY_SCRIPT)).toBeTruthy();
  });
});

describe('selector uniqueness', () => {
  it('regression: a selector must resolve to exactly one element', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    // Non-unique selectors made querySelector resolve the WRONG node, so a note
    // written seconds earlier validated as [stale] - found in manual QA 2026-08-22.
    // They also made annotations unreadable: "div.tbl > table > tbody > tr > td"
    // never told the agent which cell was meant.
    expect(OVERLAY_SCRIPT).toContain('countIn(sel) !== 1');
    expect(OVERLAY_SCRIPT).toContain("':nth-of-type('");
    expect(OVERLAY_SCRIPT).toContain('countIn(exact)===1');
    // The match count must ignore Kaya's own chrome. Counting overlay divs made
    // the check bail on selectors that were unique within the artifact
    // (found by browser probe, 2026-08-22).
    expect(OVERLAY_SCRIPT).toMatch(/countIn[\s\S]{0,200}!isOurs\(n\)/);
    expect(new Function(OVERLAY_SCRIPT)).toBeTruthy();
  });

  it('regression: deep look-alike elements and shared ids still get a selector of their own', async () => {
    // Reproduced on Kaya 0.4.3: two cards nested seven deep both came out as
    // "div > div > div > div > p", and two elements with id="dup" both as "#dup",
    // so a click on the second reopened the first one's queued note for editing.
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    const sel = OVERLAY_SCRIPT.slice(OVERLAY_SCRIPT.indexOf('function selectorFor'), OVERLAY_SCRIPT.indexOf('function svgTarget'));
    expect(sel).not.toContain("return '#'+CSS.escape(element.id)");          // an id is used only when it is unique
    expect(sel).toContain("if(countIn(byId)===1) return byId;");
    expect(sel).toContain("if(countIn(byId)===1){ chain.unshift(byId); break; }");
    expect(sel).not.toContain('chain.length<6');                             // no depth cap that gives up early
    expect(sel).toContain("if(countIn(chain.join(' > '))===1) break;");       // shortest unique form wins
    expect(sel).toContain("if(node===document.body) chain.unshift('body');"); // the full path is always unique
    expect(sel.indexOf('const countIn')).toBeLessThan(sel.indexOf('if(element.id)'));
    expect(new Function(OVERLAY_SCRIPT)).toBeTruthy();
  });
});

describe('annotate while zoomed', () => {
  it('maps a click in the lightbox clone back to the real artifact node', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    // A selector generated against the clone would never resolve in the artifact,
    // so clone clicks walk a child-index path back onto the source element.
    expect(OVERLAY_SCRIPT).toContain('function mapCloneToSource');
    expect(OVERLAY_SCRIPT).toContain('lbSource');
    expect(OVERLAY_SCRIPT).toMatch(/Array\.prototype\.indexOf\.call\(parent\.children, cur\)/);
    // annotating closes the lightbox and opens the normal popover on the source
    expect(OVERLAY_SCRIPT).toMatch(/const src=mapCloneToSource[\s\S]{0,400}closeLb\(\)/);
    expect(new Function(OVERLAY_SCRIPT)).toBeTruthy();
  });
});

import { execFile } from 'node:child_process';

// Run the real installed entrypoint, not main() in-process: exit codes, the
// --version fast path and stdout-only output are only observable from outside.
function kaya(args, cwd, env = {}) {
  return new Promise((resolveRun) => {
    execFile(process.execPath, [new URL('../bin/kaya.js', import.meta.url).pathname, ...args],
      { cwd: cwd || process.cwd(), env: { ...process.env, NO_COLOR: '1', ...env } },
      (error, stdout, stderr) => resolveRun({ code: error ? error.code : 0, stdout, stderr }));
  });
}

describe('guidance ships with the binary, not a skill file', () => {
  it('kaya --help carries the workflow rules that used to live only in the skill', async () => {
    const { code, stdout } = await kaya(['--help']);
    expect(code).toBe(0);
    // the rules an agent most often breaks must be discoverable from the CLI
    for (const rule of [
      'kaya poll <file>', 'PUT THE PRINTED URL IN YOUR REPLY', 'Answer IN Kaya, not in your own chat',
      'Address EVERY item', 'One poll per review', 'A newer poll retires an older one', '--receipt',
      '"held" counts notes', 'review window disconnected', '--keep-waiting', 'Never add it to a\n  foreground poll',
      'Add --keep-waiting when you run it in the background',
      'delegating:', 'data-kaya-ask',
      // the claim the skill file once got wrong, stated correctly
      'moves onto a newer kaya by itself', 'stopping refuses while the user has unsent notes',
    ]) expect(stdout).toContain(rule);
  });
});

describe('AXI conformance, observed from the real binary', () => {
  it('--version, -v and -V print the bare version and exit 0', async () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    for (const flag of ['--version', '-v', '-V']) {
      const { code, stdout } = await kaya([flag]);
      expect(code).toBe(0);
      expect(stdout.trim()).toBe(version);   // used to be read as an artifact path
    }
  });

  it('an unknown flag fails loud with exit 2 and names the valid ones', async () => {
    const listed = await kaya(['list', '--nonsense']);
    expect(listed.code).toBe(2);                 // used to be ignored, exit 0
    expect(listed.stdout).toContain('unknown flag --nonsense');
    const polled = await kaya(['poll', '--bogus', 'x']);
    expect(polled.code).toBe(2);                 // used to be read as the file path
    expect(polled.stdout).toContain('valid flags for `poll`: --agent-reply');
  });

  it('per-command --help is concise and does not touch any session', async () => {
    const { code, stdout } = await kaya(['poll', '--help']);
    expect(code).toBe(0);
    expect(stdout).toContain('usage: kaya poll <file>');
    expect(stdout).not.toContain('no live review');   // used to be read as a file named --help
  });

  it('errors are structured on stdout with an actionable next step', async () => {
    const { code, stdout, stderr } = await kaya(['open', 'definitely-missing.html']);
    expect(code).toBe(1);
    expect(stdout).toContain('error: "artifact not found');
    expect(stdout).toContain('code: NOT_FOUND');
    expect(stdout).toContain('kaya open <file>');
    expect(stderr).toBe('');
  });

  it('a bare stop refuses rather than killing every review on the machine', async () => {
    const { code, stdout } = await kaya(['stop']);
    expect(code).toBe(2);
    expect(stdout).toContain('--all');
  });

  it('end is idempotent: nothing running is a no-op, not an error', async () => {
    const { code, stdout } = await kaya(['end', 'never-opened.html']);
    expect(code).toBe(0);
    expect(stdout).toContain('no-op');
  });

  it('bare kaya shows live content first: identity, then this directory\'s reviews', async () => {
    const { directory } = fixture();
    const { code, stdout } = await kaya([], directory);
    expect(code).toBe(0);
    expect(stdout).toMatch(/^bin: /m);
    expect(stdout).toMatch(/^description: /m);
    expect(stdout).toContain('0 live Kaya reviews in this directory');   // definitive empty state
    expect(stdout).toContain('kaya open <file>');
  });

  it('kaya <file> is still the short form of kaya open <file>', async () => {
    const { code, stdout } = await kaya(['missing-artifact.html']);
    expect(code).toBe(1);
    expect(stdout).toContain('artifact not found');  // routed to open, not "unknown command"
  });
});

describe('poll JSON contract', () => {
  it('format=json returns the delivery as data; the default stays plain text', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const send = () => fetch(`${server.address()}__kaya/feedback`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ text: 'first', selector: '#a' }, { text: 'second' }], snapshot: '<html>S</html>' })
    });
    await send();
    const asJson = await fetch(`${server.address()}__kaya/poll?format=json`);
    expect(asJson.headers.get('content-type')).toContain('application/json');
    const d = await asJson.json();
    expect(d.feedback.map((f) => f.note)).toEqual(['first', 'second']);
    expect(d.feedback[0].selector).toBe('#a');
    expect(d.snapshot).toBeTruthy();
    expect(d.ended).toBe(false);
    await send();
    const asText = await (await fetch(`${server.address()}__kaya/poll`)).text();
    expect(asText).toContain('[item 1/2]');           // older clients see exactly what they used to
  });
});

describe('one shared server on a fixed port', () => {
  // Each test gets its own state directory and port, so nothing here touches a
  // real review running on this machine.
  async function daemonIn(stateDir, port = 0) {
    process.env.KAYA_STATE_DIR = stateDir;
    const { KayaDaemon } = await import('../src/server.js');
    const daemon = new KayaDaemon({ port, idleMs: 60_000 });
    await daemon.start();
    return daemon;
  }
  const stateDirs = [];
  function freshState() { const d = mkdtempSync(join(tmpdir(), 'kaya-state-')); stateDirs.push(d); return d; }
  afterEach(() => { process.env.KAYA_STATE_DIR = defaultTestState; stateDirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); });

  it('serves several reviews on one port, each at its own path with its own assets and API', async () => {
    const daemon = await daemonIn(freshState());
    try {
      const { directory, file: a } = fixture('<!doctype html><html><body><h1>A</h1><img src="pic.svg"></body></html>');
      writeFileSync(join(directory, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const { file: b } = fixture('<!doctype html><html><body><h1>B</h1></body></html>');
      const ua = daemon.open(a).url; const ub = daemon.open(b).url;
      expect(new URL(ua).port).toBe(new URL(ub).port);          // one port
      expect(ua).not.toBe(ub);                                    // two reviews
      expect(ua).toMatch(/\/s\/[0-9a-f]{12}\/$/);
      expect((await fetch(`${ua}pic.svg`)).status).toBe(200);   // relative assets resolve
      const page = await (await fetch(ua)).text();
      expect(page).toContain(`const base = '${new URL(ua).pathname}__kaya'`);   // API scoped to this review
      const bare = await fetch(ua.replace(/\/$/, ''), { redirect: 'manual' });
      expect(bare.status).toBe(301);                              // trailing slash enforced
      // notes posted to A never reach B
      await fetch(`${ua}__kaya/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ text: 'for A only' }] }) });
      const d = await (await fetch(`${ua}__kaya/poll?format=json`)).json();
      expect(d.feedback.map((f) => f.note)).toEqual(['for A only']);
      expect(daemon.describeAll().find((r) => r.file === b).unread).toBe(0);
    } finally { await daemon.shutdown(); }
  });

  it('undelivered notes, ended status and the URL all survive a restart', async () => {
    const state = freshState();
    const { file: a } = fixture();
    const { file: b } = fixture();
    let daemon = await daemonIn(state);
    const port = daemon.port;
    const ua = daemon.open(a).url;
    const ub = daemon.open(b).url;
    await fetch(`${ua}__kaya/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ text: 'one' }, { text: 'two' }] }) });
    await fetch(`${ub}__kaya/end?by=user`, { method: 'POST' });
    await daemon.shutdown({ restarting: true });

    daemon = await daemonIn(state, port);                         // a new process, same state on disk
    try {
      expect(daemon.url(a)).toBe(ua);                             // same URL, so the same browser origin
      const d = await (await fetch(`${ua}__kaya/poll?format=json`)).json();
      expect(d.feedback.map((f) => f.note)).toEqual(['one', 'two']);
      const h = await (await fetch(`${ub}__kaya/health`)).json();
      expect(h.ended).toBe(true);
      expect(h.endedBy).toBe('user');
    } finally { await daemon.shutdown(); }
  });

  it('a restart wakes attached polls as interrupted, never as ended', async () => {
    const daemon = await daemonIn(freshState());
    const { file } = fixture();
    const url = daemon.open(file).url;
    const polling = fetch(`${url}__kaya/poll?format=json`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 50));
    await daemon.shutdown({ restarting: true });
    const d = await polling;
    // ended:true here would make an agent stop polling during a routine upgrade
    expect(d.ended).toBe(false);
    expect(d.feedback).toEqual([]);
  });

  it('end to end: `kaya poll --keep-waiting` outlives a closed tab and returns the note sent after it reopens', async () => {
    const daemon = await daemonIn(freshState());
    try {
      const { file } = fixture();
      const url = daemon.open(file).url;
      const session = daemon.sessions.get(new URL(url).pathname.split('/')[2]);
      await fetch(`${url}__kaya/state?client=c1`);                 // the review tab is open
      let finished = false;
      const run = kaya(['poll', file, '--keep-waiting']).then((r) => { finished = true; return r; });
      const attached = Date.now() + 8000;
      while (!session.waiters.size && Date.now() < attached) await new Promise((r) => setTimeout(r, 50));
      expect(session.waiters.size).toBe(1);

      session.lastClientAt = Date.now() - 60000;                    // the tab closes, past the grace period
      session.clients.clear();
      session.sweepClients();
      await new Promise((r) => setTimeout(r, 400));
      expect(finished).toBe(false);                                 // a plain `kaya poll` has exited by now
      expect(session.waiters.size).toBe(1);

      await fetch(`${url}__kaya/state?client=c2`);                 // the reviewer comes back and sends
      await fetch(`${url}__kaya/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ text: 'came back and sent this' }] }) });
      const { code, stdout } = await run;
      expect(code).toBe(0);
      expect(stdout).toContain('status: feedback');
      expect(stdout).toContain('came back and sent this');
      expect(stdout).toContain('--keep-waiting --agent-reply');    // the next poll it is told to run keeps the option
      expect(stdout).toContain('(run it in the background) BEFORE replying');   // and stays out of the foreground
    } finally { await daemon.shutdown(); }
  }, 20000);

  it('end to end: open and reply offer --keep-waiting, and a disconnected plain poll leads with re-polling with it', async () => {
    const daemon = await daemonIn(freshState());
    try {
      const { file } = fixture();
      const opened = await kaya(['open', file, '--no-open']);
      expect(opened.code).toBe(0);
      expect(opened.stdout).toContain('to wait for their notes (add --keep-waiting when you run it in the background)');
      const replied = await kaya(['reply', file, '--agent-reply', 'Plan is up']);
      expect(replied.code).toBe(0);
      expect(replied.stdout).toContain("to wait for the user's response (add --keep-waiting when you run it in the background)");

      const url = daemon.url(file);
      const session = daemon.sessions.get(new URL(url).pathname.split('/')[2]);
      await fetch(`${url}__kaya/state?client=c1`);                 // the review tab is open
      const run = kaya(['poll', file]);
      const attached = Date.now() + 8000;
      while (!session.waiters.size && Date.now() < attached) await new Promise((r) => setTimeout(r, 50));
      expect(session.waiters.size).toBe(1);
      session.lastClientAt = Date.now() - 60000;                    // the tab closes, past the grace period
      session.clients.clear();
      session.sweepClients();
      const { code, stdout } = await run;
      expect(code).toBe(0);
      expect(stdout).toContain('status: review window disconnected');
      const step = stdout.slice(stdout.indexOf('next_step')).toLowerCase();
      expect(step).toContain('--keep-waiting` in the background now');
      // a background poller reaches the re-poll before the stop-and-ask meant for a foreground one
      expect(step.indexOf('--keep-waiting')).toBeLessThan(step.indexOf('ask the user'));
    } finally { await daemon.shutdown(); }
  }, 20000);

  it('stopping a review forgets it but keeps its conversation for the next open', async () => {
    const daemon = await daemonIn(freshState());
    try {
      const { file } = fixture();
      const url = daemon.open(file).url;
      await fetch(`${url}__kaya/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ text: 'remember me' }] }) });
      await fetch(`${url}__kaya/poll?format=json`);
      await fetch(`${url}__kaya/stop`, { method: 'POST' });
      await new Promise((r) => setTimeout(r, 30));
      expect(daemon.describeAll().some((r) => r.file === file)).toBe(false);
      expect((await fetch(url)).status).toBe(404);
      daemon.open(file);
      const st = await (await fetch(`${url}__kaya/state`)).json();
      expect(st.history.map((h) => h.text)).toContain('remember me');
    } finally { await daemon.shutdown(); }
  });

  it('regression: numbering carries on after a review is stopped and reopened, so an answer marks one note', async () => {
    const daemon = await daemonIn(freshState());
    try {
      const { file } = fixture();
      const url = daemon.open(file).url;
      const send = (...texts) => fetch(`${url}__kaya/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: texts.map((text) => ({ text })) }) });
      const poll = async () => (await (await fetch(`${url}__kaya/poll?format=json`)).json()).feedback.map((f) => f.id);
      await send('one', 'two');
      expect(await poll()).toEqual(['n1', 'n2']);
      // never collected: the forced stop drops it from the queue, its number stays taken
      await send('three');
      await fetch(`${url}__kaya/stop`, { method: 'POST' });
      await new Promise((r) => setTimeout(r, 30));
      daemon.open(file);
      await send('four');
      expect(await poll()).toEqual(['n4']);
      await fetch(`${url}__kaya/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ receipt: [{ id: 'n4', outcome: 'addressed' }] }) });
      const { history } = await (await fetch(`${url}__kaya/state`)).json();
      expect(history.filter((h) => h.role === 'you').map((h) => [h.id, h.status])).toEqual([['n1', 'seen'], ['n2', 'seen'], ['n3', 'sent'], ['n4', 'addressed']]);
    } finally { await daemon.shutdown(); }
  });

  it('regression: in a history that already repeats an id, an answer marks only the newest holder', async () => {
    const state = freshState();
    const daemon = await daemonIn(state);
    try {
      const { file } = fixture();
      writeFileSync(historyPath(file), JSON.stringify([
        { role: 'you', id: 'n2', text: 'before the stop', status: 'seen' },
        { role: 'you', id: 'n1', text: 'old', status: 'seen' },
        { role: 'you', id: 'n1', text: 'repeated', status: 'seen' },
      ]));
      const url = daemon.open(file).url;
      await fetch(`${url}__kaya/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ text: 'new' }] }) });
      const d = await (await fetch(`${url}__kaya/poll?format=json`)).json();
      expect(d.feedback.map((f) => f.id)).toEqual(['n3']);          // after the highest, not the last
      const session = daemon.session(urlKeyFor(file));
      session.setNoteStatus(['n1'], 'addressed');
      expect(session.history.map((h) => [h.text, h.status])).toEqual([['before the stop', 'seen'], ['old', 'seen'], ['repeated', 'addressed'], ['new', 'seen']]);
    } finally { await daemon.shutdown(); }
  });

  it('stops itself when nothing has used it for the idle window', async () => {
    process.env.KAYA_STATE_DIR = freshState();
    const { KayaDaemon } = await import('../src/server.js');
    const daemon = new KayaDaemon({ port: 0, idleMs: 1000 });
    await daemon.start();
    let idled = false;
    daemon.onIdle = () => { idled = true; };
    daemon.lastUsed = Date.now() - 5000;
    daemon.checkIdle();
    await new Promise((r) => setTimeout(r, 100));
    expect(idled).toBe(true);
    expect(daemon.server).toBeUndefined();
  });
});

describe('the overlay script survives being embedded in a template literal', () => {
  it('regression: no backslash escape is silently dropped from the served script', () => {
    // The overlay ships inside a JS template literal, which drops the backslash
    // in "\[" or "\d". A receipt regex once reached the browser as
    // /^[(addressed...)] (nd+)/ - a character class that never matched - so
    // outcomes rendered as plain text. Escapes must be doubled in the source.
    const src = readFileSync(new URL('../src/overlay.js', import.meta.url), 'utf8');
    const start = src.indexOf('export const OVERLAY_SCRIPT = `') + 'export const OVERLAY_SCRIPT = `'.length;
    const body = src.slice(start, src.indexOf('`;', start));
    const dropped = [...body.matchAll(/(?<!\\)\\([^\\u'"`$\n0bfnrtvx])/g)].map((m) => m[0]);
    expect(dropped).toEqual([]);
  });

  it('receipt lines render with their outcome', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    const pattern = OVERLAY_SCRIPT.match(/replace\((\/\^\\\[\(addressed\|deferred\|rejected\)[^,]+),/)[1];
    const regex = new Function(`return ${pattern}`)();
    expect('[addressed] n3 - done\n[deferred] n4 - later'.match(regex)).toEqual(['[addressed] n3', '[deferred] n4']);
  });
});

describe('the installable skill', () => {
  it('stays a pointer: it names only real commands and defers to kaya --help', async () => {
    const skill = readFileSync(new URL('../skills/kaya/SKILL.md', import.meta.url), 'utf8');
    expect(skill).toMatch(/^---\nname: kaya\ndescription: .+\n---/);
    expect(skill).toContain('--help');
    const { stdout } = await kaya(['--help']);
    const commands = [...stdout.matchAll(/^ {2}([a-z]+) /gm)].map((m) => m[1]);
    for (const used of [...skill.matchAll(/kaya(?:-editor)? ([a-z]+) /g)].map((m) => m[1])) {
      expect(commands).toContain(used);   // a skill naming a command that no longer exists has drifted
    }
    expect(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).files).toContain('skills');
  });
});

describe('the server only serves what it should, to whom it should', () => {
  // Without these, a website the user visited could make their browser register
  // any file (an SSH key) as a review and, via DNS rebinding, read it back.
  async function daemonWith(files) {
    const state = mkdtempSync(join(tmpdir(), 'kaya-sec-state-'));
    tempDirs.push(state);
    process.env.KAYA_STATE_DIR = state;
    const { KayaDaemon } = await import('../src/server.js');
    const daemon = new KayaDaemon({ port: 0, idleMs: 60_000 });
    await daemon.start();
    return daemon;
  }
  afterEach(() => { process.env.KAYA_STATE_DIR = defaultTestState; });

  it('regression: a symlink inside the artifact folder cannot serve a file outside it', async () => {
    const { directory, file } = fixture();
    const outside = mkdtempSync(join(tmpdir(), 'kaya-outside-'));
    tempDirs.push(outside);
    writeFileSync(join(outside, 'secret'), 'PRIVATE KEY MATERIAL');
    const { symlinkSync } = await import('node:fs');
    symlinkSync(join(outside, 'secret'), join(directory, 'innocent.png'));
    writeFileSync(join(directory, 'real.png'), 'fine');
    const daemon = await daemonWith();
    try {
      const url = daemon.open(file).url;
      const leaked = await fetch(`${url}innocent.png`);
      expect(leaked.status).toBe(404);
      expect(await leaked.text()).not.toContain('PRIVATE');
      expect((await fetch(`${url}real.png`)).status).toBe(200);   // real assets still served
    } finally { await daemon.shutdown(); }
  });

  it('regression: only HTML or Markdown files can become a review', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'kaya-key-'));
    tempDirs.push(outside);
    writeFileSync(join(outside, 'id_rsa'), 'PRIVATE KEY MATERIAL');
    const daemon = await daemonWith();
    try {
      const refused = await fetch(`${daemon.address()}__kaya/open`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file: join(outside, 'id_rsa') }),
      });
      expect(refused.status).toBe(400);
      expect(() => daemon.open(join(outside, 'id_rsa'))).toThrow(/HTML or Markdown/);
    } finally { await daemon.shutdown(); }
  });

  it('regression: refuses a foreign Host (DNS rebinding) and cross-site requests to the API', async () => {
    const { file } = fixture();
    const daemon = await daemonWith();
    try {
      const url = daemon.open(file).url;
      const http = await import('node:http');
      const raw = (path, headers, method = 'GET') => new Promise((done) => {
        const u = new URL(path, daemon.address());
        const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname, method, headers }, (res) => { res.resume(); done(res.statusCode); });
        req.end(method === 'POST' ? '{"file":"x"}' : undefined);
      });
      expect(await raw(url, { host: `evil.example:${daemon.port}` })).toBe(403);
      expect(await raw('/__kaya/open', { host: `127.0.0.1:${daemon.port}`, origin: 'https://evil.example', 'content-type': 'text/plain' }, 'POST')).toBe(403);
      expect(await raw(`${url}__kaya/state`, { host: `127.0.0.1:${daemon.port}`, 'sec-fetch-site': 'cross-site' })).toBe(403);
      // what must keep working: the page itself, opened from a link elsewhere, and the overlay's own calls
      expect(await raw(url, { host: `127.0.0.1:${daemon.port}`, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' })).toBe(200);
      expect(await raw(`${url}__kaya/state`, { host: `localhost:${daemon.port}`, 'sec-fetch-site': 'same-origin', origin: `http://localhost:${daemon.port}` })).toBe(200);
    } finally { await daemon.shutdown(); }
  });
});

describe('per-note delivery status', () => {
  it('a note moves from sent, to seen, to the outcome its receipt gave it', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const status = async () => (await (await fetch(`${server.address()}__kaya/state`)).json()).history.filter((h) => h.role === 'you').map((h) => [h.id, h.status, h.statusNote || null]);
    await fetch(`${server.address()}__kaya/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ text: 'one' }, { text: 'two' }] }) });
    expect(await status()).toEqual([['n1', 'sent', null], ['n2', 'sent', null]]);
    await fetch(`${server.address()}__kaya/poll?format=json`);
    expect(await status()).toEqual([['n1', 'seen', null], ['n2', 'seen', null]]);
    await fetch(`${server.address()}__kaya/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'done', receipt: [{ id: 'n1', outcome: 'addressed', note: 'fixed' }, { id: 'n2', outcome: 'deferred' }] }) });
    expect(await status()).toEqual([['n1', 'addressed', 'fixed'], ['n2', 'deferred', null]]);
  });
});

describe('annotate mode in the review page', () => {
  it('links are annotatable and followed with Cmd/Ctrl; form controls and ARIA widgets keep working', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    const native = OVERLAY_SCRIPT.slice(OVERLAY_SCRIPT.indexOf('function isNative'), OVERLAY_SCRIPT.indexOf('function isSvg'));
    expect(native).not.toMatch(/closest\("a,|closest\('a,/);          // a plain link click no longer navigates away
    for (const role of ['button', 'checkbox', 'tab', 'switch', 'menuitem', 'option', 'treeitem']) expect(OVERLAY_SCRIPT).toContain(`[role='${role}']`);
    expect(OVERLAY_SCRIPT).toContain("followKey(e) && e.target.closest && e.target.closest('a[href]')");
    expect(OVERLAY_SCRIPT).toContain('return IS_MAC ? e.metaKey : e.ctrlKey;');
  });

  it('an artifact can start Annotate on; the reviewer\'s own choice wins and survives reloads', async () => {
    const { OVERLAY_SCRIPT, overlayMarkup } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain("html.getAttribute('data-kaya-annotate')");
    expect(OVERLAY_SCRIPT).toContain('sessionStorage.setItem(MODE_KEY');
    // the internal checkbox must not share the public artifact attribute
    expect(OVERLAY_SCRIPT).toContain('data-kaya-annotate-toggle');
    expect(OVERLAY_SCRIPT).not.toMatch(/checkbox" data-kaya-annotate>/);
    expect(overlayMarkup('/tmp/x.html')).not.toContain('__KAYA_SESSION_KEY__');   // both keys substituted
  });

  it('a queued note can be edited in place before it is sent', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain('data-edit="');
    expect(OVERLAY_SCRIPT).toContain("popQueueBtn.textContent = editing ? 'Save' : 'Queue'");
    expect(OVERLAY_SCRIPT).toMatch(/findIndex\(function\(it\)\{ return it\.selector===selector && !it\.selectedText; \}\)/);
  });
});

describe('typing with an input method', () => {
  it('regression: the Enter that confirms an IME conversion never queues or sends a note', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain('function composing(e){ return e.isComposing || e.keyCode===229; }');
    expect(OVERLAY_SCRIPT.match(/if\(composing\(e\)\) return;/g).length).toBe(2);   // note popup and message box
  });
});

describe('the overlay goes where a browser sees the end of the body', () => {
  it('regression: a "</body>" inside a script string, comment or attribute is not the end tag', async () => {
    const { endTagIndex } = await import('../src/overlay.js');
    const at = (html) => endTagIndex(html, 'body');
    expect(at('<body><p>x</p></body>')).toBe(14);
    expect(at('<body><script>var a="</body>";</script></body>')).toBe(39);
    expect(at('<body><!-- </body> --></body>')).toBe(22);
    expect(at('<body><div title="a > </body>"></div></body>')).toBe(37);
    expect(at('<body><template><p></body></p></template></body>')).toBe(41);
    expect(at('<body><textarea></body></textarea></BODY >')).toBe(34);
    expect(at('<body><script>never closed </body>')).toBe(-1);
  });

  it('regression: an artifact script that mentions </body> keeps working and the overlay still loads', async () => {
    // Reproduced on Kaya 0.4.1: the overlay was pasted into the string, its own
    // </script> closed the artifact's script early, and neither of them ran.
    const { file } = fixture('<!doctype html><html><head><title>t</title></head><body><div class="mermaid">flowchart TD\nA-->B</div><script>var tpl = "<p>card</p></body>";</script></body></html>');
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const page = await (await fetch(server.address())).text();
    expect(page).toContain('var tpl = "<p>card</p></body>";</script>');
    const scriptEnd = page.indexOf('</body>";</script>') + '</body>";</script>'.length;
    expect(page.indexOf('id="kaya-overlay-script"')).toBeGreaterThan(scriptEnd);
    expect(page.indexOf('data-kaya-mermaid-runtime=')).toBeGreaterThan(scriptEnd);
  });
});

describe('keys typed into Kaya stay in Kaya', () => {
  it('regression: an artifact key handler cannot cancel what is typed into a note', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain("['keydown','keypress','keyup'].forEach(function(type){ root.addEventListener(type, function(e){ e.stopPropagation(); }); });");
  });
});

describe('unsent notes in another tab', () => {
  it('each tab is told how many unsent notes the OTHER tabs hold, and a closing tab signs off', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const state = async (query) => (await fetch(`${server.address()}__kaya/state?${query}`)).json();
    await state('client=a&staged=2');
    const b = await state('client=b&staged=0');
    expect(b.staged).toBe(2);
    expect(b.stagedElsewhere).toBe(2);
    expect((await state('client=a&staged=2')).stagedElsewhere).toBe(0);   // its own notes are not "elsewhere"
    // a reload restores the notes under a new client id; the old one must not count twice
    await state('client=a&leaving=1');
    await state('client=a2&staged=2');
    const after = await state('client=b&staged=0');
    expect(after.clients).toBe(2);
    expect(after.stagedElsewhere).toBe(2);
  });

  it('regression: Send & End from an empty tab no longer ends the review while another tab holds notes', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain('if(elsewhere && (endAfter || (!msg && !state.queued.length))){');
    expect(OVERLAY_SCRIPT).toContain('choose End session in the');
    expect(OVERLAY_SCRIPT).toContain("They stay in that tab: send them from there.");
    expect(OVERLAY_SCRIPT).toContain("'/state?client='+clientId+'&leaving=1'");
  });
});

describe('the conversation panel folds away on a wide screen', () => {
  it('hides and returns from the navbar, remembers the choice and flags what is waiting', async () => {
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    expect(OVERLAY_SCRIPT).toContain('data-convo-hide');
    expect(OVERLAY_SCRIPT).toContain('data-convo-show');
    expect(OVERLAY_SCRIPT).toContain("const hidden = !!state.convoHidden && !bottom;");
    expect(OVERLAY_SCRIPT).toContain("html.style.paddingRight = hidden ? '' : '400px';");
    expect(OVERLAY_SCRIPT).toContain("sessionStorage.setItem(CONVO_KEY, on ? 'hidden' : 'shown')");
    expect(OVERLAY_SCRIPT).toContain("' queued'");
    expect(OVERLAY_SCRIPT).toContain("' new replies'");
  });
});

describe('settings are discoverable from the help', () => {
  it('kaya --help names every environment variable Kaya reads', async () => {
    const { code, stdout } = await kaya(['--help']);
    expect(code).toBe(0);
    for (const name of ['KAYA_PORT', 'KAYA_STATE_DIR', 'KAYA_IDLE_TIMEOUT_MS', 'KAYA_DISCONNECT_GRACE_MS', 'KAYA_BROWSER']) expect(stdout).toContain(name);
  });
});

describe('kaya setup hooks repairs stale entries instead of stacking them', () => {
  // The SDK only installs from a packaged entrypoint, which it recognises by
  // the binary name, so the binary runs the way a global install runs it:
  // through a `kaya` symlink. HOME is a throwaway, the real settings are never touched.
  function seededHome() {
    const home = mkdtempSync(join(tmpdir(), 'kaya-home-'));
    tempDirs.push(home);
    const group = (command) => ({ matcher: '', hooks: [{ type: 'command', command, timeout: 10 }] });
    // Two old kaya entries from installs at different paths, with someone else's hook between them.
    const stale = JSON.stringify({ hooks: { SessionStart: [group('/old/path/kaya'), group('gh-axi'), group('/other/path/kaya')] } }, null, 2);
    for (const [dir, file] of [['.claude', 'settings.json'], ['.codex', 'hooks.json']]) {
      mkdirSync(join(home, dir));
      writeFileSync(join(home, dir, file), stale);
    }
    mkdirSync(join(home, 'bin'));
    symlinkSync(new URL('../bin/kaya.js', import.meta.url).pathname, join(home, 'bin', 'kaya'));
    return home;
  }
  function setupHooks(home) {
    return new Promise((resolveRun) => {
      execFile(process.execPath, [join(home, 'bin', 'kaya'), 'setup', 'hooks'],
        { env: { ...process.env, HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, NO_COLOR: '1' } },
        (error, stdout, stderr) => resolveRun({ code: error ? error.code : 0, stdout, stderr }));
    });
  }

  it('leaves exactly one kaya hook per agent and keeps unrelated hooks', async () => {
    const home = seededHome();
    const { code, stdout } = await setupHooks(home);
    expect(code).toBe(0);
    expect(stdout).toContain('session hooks installed');
    for (const file of [join(home, '.claude', 'settings.json'), join(home, '.codex', 'hooks.json')]) {
      const commands = JSON.parse(readFileSync(file, 'utf8')).hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
      // axi-sdk-js 0.1.13 repaired the first entry and left the second, so every new session ran Kaya twice
      expect(commands.filter((c) => c.includes('kaya'))).toEqual(['kaya']);
      expect(commands).toContain('gh-axi');
    }
  });
});

// Load an artifact through a real review server in headless Chrome and return the
// DOM once its scripts have run, so rendering and clicks are checked as a browser does them.
const chrome = browserCommand();
async function servedDom(content, windowSize = '800,600') {
  const { directory, file } = fixture(content);
  const server = new KayaReviewServer(file);
  activeServers.push(server);
  await server.start();
  return new Promise((resolveDom, rejectDom) => {
    const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-sandbox', '--disable-extensions',
      '--virtual-time-budget=8000', `--window-size=${windowSize}`, `--user-data-dir=${join(directory, 'profile')}`, '--dump-dom', server.address()],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    let dom = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { dom += chunk; });
    child.on('error', rejectDom);
    child.on('close', () => resolveDom(dom));
  });
}

describe('flow diagrams follow lavish-axi 0.1.98', () => {
  it('kaya --help steers diagrams to hand-authored inline SVG, Mermaid only on request', async () => {
    const { code, stdout } = await kaya(['--help']);
    expect(code).toBe(0);
    for (const rule of [
      'diagrams (flows, architecture, state, concepts):', 'hand-authored inline <svg>, not Mermaid',
      'Use Mermaid only when', 'follows the light or dark background',
      "An exported HTML artifact embeds it in Mermaid's default light theme",
      "a Markdown file exported with `kaya export` or the review page's", "Export standalone HTML embeds it in Mermaid's dark theme.",
      'viewBox and width:100%',
      'currentColor', 'stable id and a <title>', 'Do not build boxes and arrows from divs',
      'light, dark and at phone width',
    ]) expect(stdout).toContain(rule);
    expect(stdout).not.toContain('renders automatically, read-only.\n');   // the old one-liner was all the guidance
  });

  // Mermaid's published theme defaults: a flowchart node is filled #ECECFF in the
  // default theme and #1f2020 in the dark theme.
  const LIGHT_NODE = '#ececff', DARK_NODE = '#1f2020';
  function nodeFill(dom, name) {
    const at = dom.indexOf(`data-case="${name}"`);
    const next = dom.indexOf('data-case="', at + 1);
    const fill = dom.slice(at, next === -1 ? undefined : next).match(/\.node rect[^{]*\{fill:(#[0-9a-f]+)/i);
    return fill && fill[1].toLowerCase();
  }

  it.skipIf(!chrome)('regression: each Mermaid diagram takes the theme of the background behind it', async () => {
    // Reproduced on Kaya 0.4.4: a flowchart on a light page rendered as dark boxes
    // with light gray labels. Kaya paints <html> and <body> dark under every
    // artifact, so a diagram in a light wrapper, or in a gradient section that sets
    // its own dark text, was still read as dark.
    const flow = 'flowchart TD\nA[Start] --> B[Finish]';
    const dom = await servedDom(`<!doctype html><html><body>
<div class="mermaid" data-case="kaya-dark-base">${flow}</div>
<div style="background:#fff;color:#111"><div class="mermaid" data-case="white-wrapper">${flow}</div></div>
<section style="background:linear-gradient(#fff,#f1f5f9);color:#1e293b"><div class="mermaid" data-case="light-gradient">${flow}</div></section>
<section style="background:linear-gradient(#0f172a,#1e293b);color:#e2e8f0"><div class="mermaid" data-case="dark-gradient">${flow}</div></section>
</body></html>`);
    expect(nodeFill(dom, 'kaya-dark-base')).toBe(DARK_NODE);
    expect(nodeFill(dom, 'white-wrapper')).toBe(LIGHT_NODE);
    expect(nodeFill(dom, 'light-gradient')).toBe(LIGHT_NODE);
    expect(nodeFill(dom, 'dark-gradient')).toBe(DARK_NODE);
  }, 30000);

  it.skipIf(!chrome)('regression: one broken diagram does not make every page change redraw the others', async () => {
    // Mermaid draws the valid diagrams and then throws for the broken one. Kaya then
    // never recorded a theme, so every class change or form change redrew them all.
    const dom = await servedDom(`<!doctype html><html><body>
<div class="mermaid">flowchart TD\nA[Start] --> B[Finish]</div>
<div class="mermaid">flowchart TD\nA[Start --></div>
<script>
let drawn = 0;
new MutationObserver((records) => {
  for (const r of records) if (r.target.classList && r.target.classList.contains('mermaid')) for (const n of r.addedNodes) if (n.nodeName.toLowerCase() === 'svg') drawn++;
}).observe(document.body, { childList: true, subtree: true });
window.addEventListener('load', () => setTimeout(() => {
  const before = drawn;
  document.documentElement.classList.add('flip');
  document.dispatchEvent(new Event('change'));
  setTimeout(() => document.body.setAttribute('data-drawn', before + ' then ' + drawn), 2000);
}, 2000));
</script></body></html>`);
    const [, before, after] = dom.match(/data-drawn="(\d+) then (\d+)"/) || [];
    expect(Number(before)).toBeGreaterThan(0);
    expect(after).toBe(before);
  }, 30000);

  it.skipIf(!chrome)('a click on an SVG diagram node is named by its own <title>, not title and label run together', async () => {
    // The contract in the README and kaya --help: "the note is named by the title".
    const dom = await servedDom(`<!doctype html><html data-kaya-annotate="on"><body><main style="padding:40px">
<svg viewBox="0 0 200 100" width="200" height="100"><g id="n1"><title>API gateway</title><rect x="10" y="10" width="80" height="40" fill="#ccc"/><text x="20" y="35">API</text></g></svg>
</main><script>
window.addEventListener('load', () => setTimeout(() => {
  const rect = document.querySelector('#n1 rect'), box = rect.getBoundingClientRect();
  rect.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: box.left + 5, clientY: box.top + 5 }));
}, 500));
</script></body></html>`);
    expect((dom.match(/<div id="kaya-pop"[^>]*><div[^>]*data-pop-head[^>]*>([\s\S]*?)<\/div>/) || [])[1]).toBe('Annotate <b>API gateway</b>');
  }, 30000);
});

describe('the author marks a recommended answer', () => {
  // The README's worked example: options rewrite|patch|leave it, recommended "patch",
  // answered as [ask] approach = patch. The page records what it sees as JSON in a
  // <script> element, which a DOM dump writes out verbatim.
  const APPROACH = '<div data-kaya-ask="approach" data-kaya-label="Which approach?" data-kaya-options="rewrite|patch|leave it" data-kaya-recommended="patch"></div>';
  const pageReport = (dom) => JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1]);
  // The staged queue is the persisted drawer (sessionStorage kaya:staged:*) whose
  // agentText Send posts unchanged. Colour transitions are finished before reading,
  // since headless virtual time does not run them.
  const HELPERS = `function look(){ document.getAnimations().forEach((a) => a.finish());
  return [...document.querySelectorAll('[data-kaya-ask="approach"] button')].map((b) => ({
  text: b.textContent.trim(), fill: getComputedStyle(b).backgroundColor, mark: getComputedStyle(b, '::before').content })); }
function staged(){ return Object.keys(sessionStorage).filter((k) => k.startsWith('kaya:staged:'))
  .flatMap((k) => JSON.parse(sessionStorage.getItem(k)).queued.map((q) => q.agentText)); }
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function pick(opt){
  [...document.querySelectorAll('[data-kaya-ask="approach"] button')].find((b) => b.textContent.trim().startsWith(opt)).click();
  await wait(400);
  return { look: look(), staged: staged() };
}`;

  it.skipIf(!chrome)('only the marked option carries the tag; a value matching no option warns and is ignored; nothing is picked', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main>
<script>window.kayaWarnings = []; (() => { const warn = console.warn; console.warn = (...a) => { kayaWarnings.push(a.join(' ')); warn.apply(console, a); }; })();</script>
${APPROACH}
<div data-kaya-ask="owner" data-kaya-label="Who owns it?" data-kaya-options="me|you" data-kaya-recommended="nobody"></div>
<div data-kaya-ask="when" data-kaya-label="When?" data-kaya-options="now|later"></div>
<script type="application/json" id="report"></script>
</main><script>
window.addEventListener('load', () => setTimeout(() => {
  const asks = {};
  for (const ask of document.querySelectorAll('[data-kaya-ask]')) asks[ask.getAttribute('data-kaya-ask')] = [...ask.querySelectorAll('button')]
    .map((b) => ({ text: b.textContent.trim(), html: b.innerHTML, classes: [...b.classList] }));
  document.getElementById('report').textContent = JSON.stringify({ asks, warnings: kayaWarnings.filter((w) => w.includes('data-kaya-recommended')) });
}, 500));
</script></body></html>`);
    const { asks, warnings } = pageReport(dom);
    expect(asks.approach.map((b) => b.text)).toEqual(['rewrite', 'patch Recommended', 'leave it']);
    expect(asks.approach[1].html).toContain('<span class="kaya-ask-tag">Recommended</span>');
    const all = Object.values(asks).flat();
    expect(all.filter((b) => b.classes.includes('kaya-rec')).map((b) => b.text)).toEqual(['patch Recommended']);
    expect(all.filter((b) => b.html.includes('Recommended'))).toHaveLength(1);
    expect(all.filter((b) => b.classes.includes('kaya-on'))).toEqual([]);
    expect(asks.owner.map((b) => b.text)).toEqual(['me', 'you']);
    expect(asks.when.map((b) => b.text)).toEqual(['now', 'later']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('nobody');
  }, 30000);

  it.skipIf(!chrome)('regression: the recommended option does not look picked, and a picked option always looks the same', async () => {
    // Reproduced on the first build: the recommended button was filled exactly like a
    // picked one, so an unanswered question looked answered.
    const dom = await servedDom(`<!doctype html><html><body><main>${APPROACH}
<script type="application/json" id="report"></script></main><script>
${HELPERS}
window.addEventListener('load', async () => {
  await wait(500);
  const before = look();
  const other = await pick('rewrite');
  const rec = await pick('patch');
  document.getElementById('report').textContent = JSON.stringify({ before, other, rec });
});
</script></body></html>`);
    const { before, other, rec } = pageReport(dom);
    const [plain, recommended] = before;
    const picked = other.look[0];
    // before any click the recommended option is unfilled and unmarked, like every other option
    expect(recommended.fill).toBe(plain.fill);
    expect(recommended.mark).toBe(plain.mark);
    expect(picked.fill).not.toBe(plain.fill);
    expect(picked.mark).not.toBe(plain.mark);
    // picking another option: it is the only one that looks picked
    expect(other.look[1].fill).toBe(plain.fill);
    expect(other.look[1].mark).toBe(plain.mark);
    expect(other.staged).toEqual(['[ask] approach = rewrite']);
    // picking the recommended option: it looks like any picked option, keeps its tag,
    // and the answer is the option's own text
    expect(rec.look[1]).toEqual({ text: 'patch Recommended', fill: picked.fill, mark: picked.mark });
    expect(rec.look[0]).toEqual({ text: 'rewrite', fill: plain.fill, mark: plain.mark });
    expect(rec.staged).toEqual(['[ask] approach = patch']);
  }, 30000);

  it.skipIf(!chrome)('regression: a reload shows the picked answer as picked again', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main>${APPROACH}
<script type="application/json" id="report"></script></main><script>
${HELPERS}
window.addEventListener('load', async () => {
  await wait(500);
  const saved = sessionStorage.getItem('before-reload');
  if (!saved) {
    sessionStorage.setItem('before-reload', JSON.stringify(await pick('rewrite')));
    location.reload();
    return;
  }
  document.getElementById('report').textContent = JSON.stringify({ before: JSON.parse(saved), after: { look: look(), staged: staged() } });
});
</script></body></html>`);
    const { before, after } = pageReport(dom);
    expect(before.look[0].fill).not.toBe(before.look[1].fill);
    expect(after).toEqual(before);
  }, 30000);

  it.skipIf(!chrome)('regression: removing a queued answer clears its button', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main>${APPROACH}
<script type="application/json" id="report"></script></main><script>
${HELPERS}
window.addEventListener('load', async () => {
  await wait(500);
  const before = look();
  await pick('rewrite');
  document.querySelector('#kaya-convo .kaya-pi-x').click();
  await wait(400);
  document.getElementById('report').textContent = JSON.stringify({ before, after: look(), staged: staged() });
});
</script></body></html>`);
    const { before, after, staged } = pageReport(dom);
    expect(staged).toEqual([]);
    expect(after).toEqual(before);
  }, 30000);

  it.skipIf(!chrome)('regression: a sent answer still looks picked after a reload', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main>${APPROACH}
<script type="application/json" id="report"></script></main><script>
${HELPERS}
window.addEventListener('load', async () => {
  await wait(500);
  const saved = sessionStorage.getItem('before-reload');
  if (!saved) {
    const first = await pick('patch');
    document.querySelector('#kaya-convo [data-send]').click();
    await wait(1000);
    const second = await pick('rewrite');
    document.querySelector('#kaya-convo [data-send]').click();
    await wait(1000);
    sessionStorage.setItem('before-reload', JSON.stringify({ first, second, unsent: staged() }));
    location.reload();
    return;
  }
  await wait(1000);
  const reloaded = { look: look(), staged: staged() };
  await pick('leave it');
  document.querySelector('#kaya-convo .kaya-pi-x').click();
  await wait(400);
  document.getElementById('report').textContent = JSON.stringify({ ...JSON.parse(saved), reloaded, removed: look() });
});
</script></body></html>`);
    const { first, second, unsent, reloaded, removed } = pageReport(dom);
    expect(second.look[0].fill).not.toBe(first.look[0].fill);
    expect(unsent).toEqual([]);
    expect(reloaded).toEqual({ look: second.look, staged: [] });
    // removing an unsent change of mind goes back to the answer the agent has
    expect(removed).toEqual(second.look);
  }, 30000);

  it.skipIf(!chrome)('regression: editing a queued answer marks the option the edited text begins with', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main>
<div data-kaya-ask="approach" data-kaya-options="rewrite|patch|patch later|no"></div>
<script type="application/json" id="report"></script></main><script>
${HELPERS}
async function edit(text){
  document.querySelector('#kaya-convo [data-edit]').click();
  document.querySelector('#kaya-pop textarea').value = text;
  document.querySelector('#kaya-pop [data-pop-queue]').click();
  await wait(400);
  return { look: look(), staged: staged() };
}
window.addEventListener('load', async () => {
  await wait(500);
  const none = look();
  const picks = {};
  for (const opt of ['rewrite', 'patch', 'patch later']) picks[opt] = (await pick(opt === 'patch later' ? 'patch l' : opt)).look;
  await pick('rewrite');
  const edits = {
    remark: await edit('[ask] approach = rewrite, but keep the tests'),
    moved: await edit('[ask] approach = patch'),
    longer: await edit('[ask] approach = patch later'),
    other: await edit('[ask] approach = not sure yet'),
  };
  document.getElementById('report').textContent = JSON.stringify({ none, picks, edits });
});
</script></body></html>`);
    const { none, picks, edits } = pageReport(dom);
    expect(picks.rewrite).not.toEqual(none);
    expect(edits.remark).toEqual({ look: picks.rewrite, staged: ['[ask] approach = rewrite, but keep the tests'] });
    expect(edits.moved).toEqual({ look: picks.patch, staged: ['[ask] approach = patch'] });
    expect(edits.longer).toEqual({ look: picks['patch later'], staged: ['[ask] approach = patch later'] });
    expect(edits.other).toEqual({ look: none, staged: ['[ask] approach = not sure yet'] });
  }, 30000);

  it('kaya --help tells agents to mark the recommended option instead of writing it into the text', async () => {
    const { code, stdout } = await kaya(['--help']);
    expect(code).toBe(0);
    expect(stdout).toContain('data-kaya-recommended="b"');
    expect(stdout).toContain('Do not write "(recommended)" into the option text.');
  });
});

describe('the tab is named after the file unless the page names itself', () => {
  it('regression: a <title> in a comment, a template, a script or an inline SVG is not the page title', async () => {
    const { injectTitle } = await import('../src/overlay.js');
    const named = (html) => injectTitle(html, 'plan.html').includes('<title>plan.html</title>');
    expect(named('<html><head></head><body></body></html>')).toBe(true);
    expect(named('<html><head><title>Mine</title></head><body></body></html>')).toBe(false);
    // Reproduced on Kaya 0.4.4: each of these left the tab showing the bare address
    expect(named('<!doctype html><!-- from the old deck: <title>Old deck</title> --><html><head></head><body></body></html>')).toBe(true);
    expect(named('<html><head></head><body><svg viewBox="0 0 9 9"><title>Flow</title><rect/></svg></body></html>')).toBe(true);
    expect(named('<html><head></head><body><template><title>x</title></template><script>var t = "<title>x</title>";</script></body></html>')).toBe(true);
    expect(named('<html><body><svg><svg></svg><title>inner</title></svg><math><title>m</title></math></body></html>')).toBe(true);
    // a real title after a drawing, or after a self-closed <svg/>, still counts
    expect(named('<html><body><svg/><svg><title>Flow</title></svg><title>Mine</title></body></html>')).toBe(false);
  });

  it('regression: Kaya\'s title and dark default go in the real <head>, never into a comment that mentions one', async () => {
    const { injectTitle, injectBaseTheme } = await import('../src/overlay.js');
    const page = '<!-- keep the <head> lean --><html><head><meta charset="utf-8"></head><body></body></html>';
    expect(injectTitle(page, 'plan.html')).toBe('<!-- keep the <head> lean --><html><head><title>plan.html</title><meta charset="utf-8"></head><body></body></html>');
    expect(injectBaseTheme(page)).toContain('<!-- keep the <head> lean --><html><head><style id="kaya-base">');
    expect(injectTitle('<html lang="en"><body></body></html>', 'a.html')).toBe('<html lang="en"><head><title>a.html</title></head><body></body></html>');
    expect(injectTitle('<header>x</header>', 'a.html')).toBe('<head><title>a.html</title></head><header>x</header>');   // <header> is not <head>
  });

  it('a served page whose only <title> is commented out is named after its file', async () => {
    const { file } = fixture('<!doctype html><!-- <title>Old deck</title> --><html><head></head><body><h1>Q4</h1></body></html>');
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const page = await (await fetch(server.address())).text();
    expect(page).toContain('<head><title>artifact.html</title>');
    expect(page).toContain('<!-- <title>Old deck</title> -->');
  });
});

async function freePort() {
  const { createServer } = await import('node:net');
  return new Promise((resolvePort) => {
    const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolvePort(port)); });
  });
}

// The working directory of a running process, or null where it cannot be read.
async function processCwd(pid) {
  const { existsSync, readlinkSync } = await import('node:fs');
  if (existsSync(`/proc/${pid}/cwd`)) return readlinkSync(`/proc/${pid}/cwd`);
  const lsof = ['/usr/sbin/lsof', '/usr/bin/lsof'].find((p) => existsSync(p));
  if (!lsof) return null;
  const out = await new Promise((resolveRun) => execFile(lsof, ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], (_e, stdout) => resolveRun(stdout || '')));
  const line = out.split('\n').find((l) => l.startsWith('n'));
  return line ? line.slice(1) : null;
}

describe('the shared server runs from the state directory', () => {
  it('regression: it never holds the folder kaya was first called from', async () => {
    // Reproduced on Kaya 0.4.4: started from a mounted disk image, the server
    // kept that disk from ejecting ("Resource busy") though no review was on it.
    const caller = mkdtempSync(join(tmpdir(), 'kaya-caller-'));
    tempDirs.push(caller);
    const { file } = fixture();
    const env = { KAYA_STATE_DIR: 'state', KAYA_PORT: String(await freePort()) };   // relative on purpose
    const opened = await kaya(['open', file, '--no-open'], caller, env);
    try {
      expect(opened.code).toBe(0);
      const { realpathSync } = await import('node:fs');
      const state = join(caller, 'state');
      // the server resolved the same state folder as the CLI, not state/state
      const { pid } = JSON.parse(readFileSync(join(state, 'daemon.json'), 'utf8'));
      const cwd = await processCwd(pid);
      if (cwd !== null) expect(realpathSync(cwd)).toBe(realpathSync(state));
    } finally { await kaya(['stop', '--all'], caller, env); }
  });
});

describe('discovery checks who answers, not just the recorded address', () => {
  const states = [];
  function freshState() { const d = mkdtempSync(join(tmpdir(), 'kaya-state-')); states.push(d); return d; }
  afterEach(() => { process.env.KAYA_STATE_DIR = defaultTestState; states.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); });

  it('regression: a leftover per-file record never hands out, or stops, another review\'s server', async () => {
    // A per-file server that died left its record; another review's server later
    // got the same port. Reproduced on Kaya 0.4.4: opening the first file gave
    // the second file's URL, and stopping the first file took the second down.
    const state = freshState();
    process.env.KAYA_STATE_DIR = state;
    const { startKayaServer } = await import('../src/server.js');
    const { writeRegistry, readDaemon } = await import('../src/registry.js');
    const { file: a } = fixture();
    const { file: b } = fixture();
    const other = await startKayaServer(b);
    writeRegistry(a, { port: other.port, pid: process.pid + 1, host: '127.0.0.1' });
    const env = { KAYA_STATE_DIR: state, KAYA_PORT: String(await freePort()) };
    try {
      const listed = await kaya(['list'], undefined, env);
      expect(listed.stdout).not.toContain(a);
      const opened = await kaya(['open', a, '--no-open'], undefined, env);
      expect(opened.code).toBe(0);
      expect(opened.stdout).not.toContain(other.address());
      expect(opened.stdout).toMatch(/\/s\/[0-9a-f]{12}\//);           // its own review on the shared server
      await kaya(['stop', a], undefined, env);
      const health = await (await fetch(`${other.address()}__kaya/health`)).json();
      expect(health.file).toBe(b);                                         // the other review is still up
    } finally {
      const daemon = readDaemon();
      if (daemon) await fetch(`http://127.0.0.1:${daemon.port}/__kaya/shutdown`, { method: 'POST' }).catch(() => {});
      await other.close();
    }
  });

  it('regression: a leftover shared-server record never stops a shared server that is not the one it names', async () => {
    // A server answering on the recorded port with another process id belongs
    // to another state folder. Reproduced on Kaya 0.4.4: `kaya stop --all` from
    // the folder with the leftover record stopped the other folder's reviews and
    // shut its server down.
    const first = freshState();
    process.env.KAYA_STATE_DIR = first;
    const { KayaDaemon } = await import('../src/server.js');
    const daemon = new KayaDaemon({ port: 0, idleMs: 60_000 });
    await daemon.start();
    try {
      const { file } = fixture();
      daemon.open(file);
      const second = freshState();
      writeFileSync(join(second, 'daemon.json'), JSON.stringify({ port: daemon.port, host: '127.0.0.1', pid: process.pid + 1, version: '0.0.1' }));
      const env = { KAYA_STATE_DIR: second, KAYA_PORT: String(daemon.port) };
      expect((await kaya(['list'], undefined, env)).stdout).not.toContain(file);
      await kaya(['stop', '--all'], undefined, env);
      expect(daemon.server).toBeDefined();                                 // still serving
      expect(daemon.describeAll().map((r) => r.file)).toContain(file);     // its review untouched
      expect((await fetch(`${daemon.url(file)}__kaya/health`)).status).toBe(200);
    } finally { await daemon.shutdown(); }
  });
});

describe('kaya end never silently drops notes', () => {
  const states = [];
  afterEach(() => { process.env.KAYA_STATE_DIR = defaultTestState; states.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); });

  // A real shared server in this process, and the real CLI pointed at it.
  async function liveReview() {
    const state = mkdtempSync(join(tmpdir(), 'kaya-state-'));
    states.push(state);
    process.env.KAYA_STATE_DIR = state;
    const { KayaDaemon } = await import('../src/server.js');
    const daemon = new KayaDaemon({ port: 0, idleMs: 60_000 });
    await daemon.start();
    const { file } = fixture();
    daemon.open(file);
    const base = daemon.url(file);
    const env = { KAYA_STATE_DIR: state, KAYA_PORT: String(daemon.port) };
    const health = async () => (await fetch(`${base}__kaya/health`)).json();
    return { daemon, file, base, env, health };
  }

  it('regression: refuses while the browser holds notes typed but not sent', async () => {
    // Reproduced on Kaya 0.4.7: `kaya stop` refused here, `kaya end` ended the review.
    const { daemon, file, base, env, health } = await liveReview();
    try {
      await fetch(`${base}__kaya/state?client=c1&staged=2`);
      const ended = await kaya(['end', file], undefined, env);
      expect(ended.code).toBe(1);
      expect(ended.stdout).toContain('code: UNSENT_NOTES');
      expect(ended.stdout).toContain('2 unsent notes');
      expect(ended.stdout).toContain('--force');
      expect((await health()).ended).toBe(false);                 // still open, notes still there
    } finally { await daemon.shutdown(); }
  });

  it('regression: refuses while sent notes wait for a poll that never collected them', async () => {
    const { daemon, file, base, env, health } = await liveReview();
    try {
      await fetch(`${base}__kaya/feedback`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: 'please fix the header' }], client: 'c1' }),
      });
      const listed = await kaya(['list'], undefined, env);
      expect(listed.stdout).toMatch(/unread/);
      const ended = await kaya(['end', file], undefined, env);
      expect(ended.code).toBe(1);
      expect(ended.stdout).toContain('code: UNSENT_NOTES');
      expect(ended.stdout).toContain('1 sent note no agent has collected');
      expect(ended.stdout).toContain('kaya poll');
      expect((await health()).ended).toBe(false);
    } finally { await daemon.shutdown(); }
  });

  it('regression: a review the user ended with Send & End, with no poll attached, still reports its sent notes', async () => {
    // Reproduced on this change before the fix: `kaya end` answered "already
    // ended (no-op)" and exited 0, so nothing ever collected the notes.
    const { daemon, file, base, env } = await liveReview();
    try {
      await fetch(`${base}__kaya/feedback`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: 'please fix the header' }], endSession: true, client: 'c1' }),
      });
      const ended = await kaya(['end', file], undefined, env);
      expect(ended.code).toBe(1);
      expect(ended.stdout).toContain('code: UNSENT_NOTES');
      expect(ended.stdout).toContain('1 sent note no agent has collected');
      expect(ended.stdout).toContain(`kaya poll ${file}`);
      const collected = await (await fetch(`${base}__kaya/poll?format=json`)).json();
      expect(collected.feedback.map((f) => f.note)).toEqual(['please fix the header']);   // still there to collect
      const again = await kaya(['end', file], undefined, env);
      expect(again.code).toBe(0);
      expect(again.stdout).toContain('already ended (no-op)');
    } finally { await daemon.shutdown(); }
  });

  it('--force ends anyway, and a review with nothing pending ends as before', async () => {
    const { daemon, file, base, env, health } = await liveReview();
    try {
      const clean = await kaya(['end', file], undefined, env);
      expect(clean.code).toBe(0);
      expect(clean.stdout).toContain('status: ended');
      await fetch(`${base}__kaya/reopen`, { method: 'POST' });
      await fetch(`${base}__kaya/state?client=c1&staged=1`);
      const forced = await kaya(['end', file, '--force'], undefined, env);
      expect(forced.code).toBe(0);
      expect(forced.stdout).toContain('status: ended');
      expect((await health()).ended).toBe(true);
    } finally { await daemon.shutdown(); }
  });

  it('kaya list shows unsent and uncollected counts', async () => {
    const { daemon, base, env } = await liveReview();
    try {
      await fetch(`${base}__kaya/state?client=c1&staged=3`);
      await fetch(`${base}__kaya/feedback`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: 'a' }, { text: 'b' }], client: 'c2' }),
      });
      const listed = await kaya(['list'], undefined, env);
      expect(listed.code).toBe(0);
      // Readers of `kaya list` take unread from right after the status and the
      // last-active age from the last field, so the new column sits between them.
      expect(listed.stdout).toContain('{name,url,status,unread,unsent,active}');
      expect(listed.stdout).toMatch(/,open,2,3,[^,\n]+$/m);          // unread 2, unsent 3, then the age
    } finally { await daemon.shutdown(); }
  });

  it('regression: a review on a per-file server, whose health carries no unread count, still blocks the end', async () => {
    // `kaya end` and `kaya list` reach whatever server is already running, such
    // as a per-file server from an older kaya. Its health reply has never carried
    // an unread count, so reading the count there let the end go through with
    // the sent notes uncollected. Every server reports them as `queued` on its
    // state endpoint.
    const state = mkdtempSync(join(tmpdir(), 'kaya-state-'));
    states.push(state);
    process.env.KAYA_STATE_DIR = state;
    const { startKayaServer } = await import('../src/server.js');
    const { file } = fixture();
    const server = await startKayaServer(file);
    const env = { KAYA_STATE_DIR: state, KAYA_PORT: String(await freePort()) };
    try {
      await fetch(`${server.address()}__kaya/feedback`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: 'please fix the header' }], client: 'c1' }),
      });
      const listed = await kaya(['list'], undefined, env);
      expect(listed.stdout).toMatch(/,open,1,0,/);                   // unread 1, unsent 0
      const ended = await kaya(['end', file], undefined, env);
      expect(ended.code).toBe(1);
      expect(ended.stdout).toContain('code: UNSENT_NOTES');
      expect(ended.stdout).toContain('1 sent note no agent has collected');
      expect((await (await fetch(`${server.address()}__kaya/health`)).json()).ended).toBe(false);
    } finally { await server.close(); }
  });

  it('regression: kaya stop refuses while sent notes wait for a poll, and --force stops anyway', async () => {
    // Stopping deletes the saved queue, so on Kaya 0.4.7 `kaya stop` silently
    // dropped sent notes no poll had collected.
    const { daemon, file, base, env } = await liveReview();
    try {
      await fetch(`${base}__kaya/feedback`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: 'please fix the header' }], client: 'c1' }),
      });
      const refused = await kaya(['stop', file], undefined, env);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toContain('code: UNSENT_NOTES');
      expect(refused.stdout).toContain('1 sent note no agent has collected');
      expect(refused.stdout).toContain('kaya poll');
      expect(refused.stdout).toContain('--force');
      expect((await fetch(`${base}__kaya/health`)).status).toBe(200);          // still running
      const forced = await kaya(['stop', file, '--force'], undefined, env);
      expect(forced.code).toBe(0);
      await new Promise((r) => setTimeout(r, 30));
      expect(daemon.describeAll().some((r) => r.file === file)).toBe(false);   // stopped
    } finally { await daemon.shutdown(); }
  });
});

describe('half an emoji never reaches a saved review', () => {
  it('regression: a note label clipped through an emoji keeps the emoji whole or drops it', async () => {
    // Reproduced on Kaya 0.4.8: clicking an element whose text had an emoji at the
    // 70th character saved the label as "AAA...\ud83d" in the review history,
    // which strict JSON readers (Python's, for one) then refused to print.
    const { OVERLAY_SCRIPT } = await import('../src/overlay.js');
    const source = OVERLAY_SCRIPT.match(/function clip\(s,n\)\{[^\n]*\}/)[0];
    const clip = new Function(`${source}; return clip;`)();
    const cut = clip(`${'A'.repeat(69)}\u{1F600} tail`, 70);
    expect(cut).toBe(`${'A'.repeat(69)}\u2026`);
    expect(cut.isWellFormed()).toBe(true);
    expect(clip(`${'A'.repeat(68)}\u{1F600} tail`, 70)).toBe(`${'A'.repeat(68)}\u{1F600}\u2026`);
    expect(clip(`  short\n\ttext  `, 70)).toBe('short text');
  });

  it('regression: text sent to the server is made whole before it is kept or delivered', async () => {
    // A tab still running an older overlay, or an artifact whose own text holds
    // half an emoji, must not put one in the saved history or the poll.
    const stateDir = mkdtempSync(join(tmpdir(), 'kaya-state-'));
    tempDirs.push(stateDir);
    process.env.KAYA_STATE_DIR = stateDir;
    try {
      const { file } = fixture();
      const server = new KayaReviewServer(file);
      activeServers.push(server);
      await server.start();
      const half = 'AAA\ud83d';
      await fetch(`${server.address()}__kaya/feedback`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: `note ${half}`, ref: `${half}\u2026`, selector: '#a', selectedText: `picked ${half}` }] }),
      });
      const delivered = await (await fetch(`${server.address()}__kaya/poll?format=json`)).json();
      expect(delivered.feedback[0].note).toBe('note AAA\ufffd');
      expect(delivered.feedback[0].selected).toBe('picked AAA\ufffd');
      await fetch(`${server.address()}__kaya/reply`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: `done ${half}`, receipt: [{ id: 'n1', outcome: 'addressed', note: `fixed ${half}` }] }),
      });
      const { keyFor } = await import('../src/registry.js');
      const saved = readFileSync(join(stateDir, `${keyFor(server.file)}.history.json`), 'utf8');
      expect(saved).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
      const history = JSON.parse(saved);
      expect(history[0].ref).toBe('AAA\ufffd\u2026');
      expect(history[0].statusNote).toBe('fixed AAA\ufffd');
      expect(history[1].text).toContain('done AAA\ufffd');
      for (const entry of history) for (const value of Object.values(entry)) if (typeof value === 'string') expect(value.isWellFormed()).toBe(true);
    } finally { process.env.KAYA_STATE_DIR = defaultTestState; }
  });

  it('a history saved with half an emoji by an older Kaya is read back whole and saved clean', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'kaya-state-'));
    tempDirs.push(stateDir);
    process.env.KAYA_STATE_DIR = stateDir;
    try {
      const { file } = fixture();
      const { keyFor } = await import('../src/registry.js');
      const path = join(stateDir, `${keyFor(file)}.history.json`);
      writeFileSync(path, JSON.stringify([{ role: 'you', id: 'n1', text: 'old note', ref: 'AAA\ud83d\u2026', status: 'sent' }]));
      expect(readFileSync(path, 'utf8')).toContain('\\ud83d');
      const server = new KayaReviewServer(file);
      activeServers.push(server);
      await server.start();
      const { history } = await (await fetch(`${server.address()}__kaya/state`)).json();
      expect(history[0].ref).toBe('AAA\ufffd\u2026');
      await fetch(`${server.address()}__kaya/feedback`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [{ text: 'new note' }] }),
      });
      expect(readFileSync(path, 'utf8')).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
    } finally { process.env.KAYA_STATE_DIR = defaultTestState; }
  });
});

describe('state folder survives a restart (0.4.10)', () => {
  // A home folder and temp folder of their own, with no KAYA_STATE_DIR.
  async function machine() {
    const home = mkdtempSync(join(tmpdir(), 'kaya-home-'));
    const temp = mkdtempSync(join(tmpdir(), 'kaya-tmp-'));
    tempDirs.push(home, temp);
    const old = join(temp, 'kaya-editor');
    mkdirSync(old);
    return { old, state: join(home, '.kaya-editor'), env: { HOME: home, TMPDIR: `${temp}/`, KAYA_STATE_DIR: '', KAYA_PORT: String(await freePort()) } };
  }
  const note = (text, extra = {}) => ({ id: 'n1', text, tag: 'comment', rawText: `[comment]\n${text}`, attachments: [], ...extra });

  it('only a starting server moves old temp state, and an uncollected image note still opens', async () => {
    const { old, state, env } = await machine();
    const { file } = fixture();
    const key = keyFor(file);
    const image = join(old, `${key}.att-abc.png`);
    writeFileSync(image, 'image bytes');
    writeFileSync(join(old, `${key}.history.json`), JSON.stringify([{ role: 'you', id: 'n1', text: 'see image', status: 'sent' }]));
    writeFileSync(join(old, `${key}.session.json`), JSON.stringify({ file, ended: false, queue: [note('see image', { attachments: [image], rawText: `[comment]\nsee image\nattached (open these): ${image}` })], seq: 1 }));

    expect((await kaya(['list'], undefined, env)).code).toBe(0);
    expect(existsSync(join(old, `${key}.session.json`))).toBe(true);

    try {
      expect((await kaya(['open', file, '--no-open'], undefined, env)).code).toBe(0);
      const polled = await fetch(`http://127.0.0.1:${env.KAYA_PORT}/s/${urlKeyFor(file)}/__kaya/poll?format=json`);
      const [item] = (await polled.json()).feedback;
      const moved = join(state, `${key}.att-abc.png`);
      expect(item.attachments).toEqual([moved]);
      expect(item.rawText).toContain(moved);
      expect(item.rawText).not.toContain(old);
      expect(readFileSync(moved, 'utf8')).toBe('image bytes');
      expect(readFileSync(image, 'utf8')).toBe('image bytes');   // a path already handed out keeps working
      expect(statSync(state).mode & 0o777).toBe(0o700);
    } finally { await kaya(['stop', '--all', '--force'], undefined, env); }
  }, 30000);

  it('a name clash keeps the newer state in use and deletes neither copy', async () => {
    const { old, state, env } = await machine();
    mkdirSync(state);
    const { file: a } = fixture(), { file: b } = fixture();
    const put = (directory, file, text, at) => {
      const path = join(directory, `${keyFor(file)}.history.json`);
      writeFileSync(path, JSON.stringify([{ role: 'you', id: 'n1', text }]));
      utimesSync(path, at, at);
      return path;
    };
    const homeA = put(state, a, 'newer at home', 2000), oldA = put(old, a, 'older in temp', 1000);
    const homeB = put(state, b, 'older at home', 1000); put(old, b, 'newer in temp', 2000);
    try {
      expect((await kaya(['open', a, '--no-open'], undefined, env)).code).toBe(0);
      expect(readFileSync(homeA, 'utf8')).toContain('newer at home');
      expect(readFileSync(`${oldA}.replaced`, 'utf8')).toContain('older in temp');
      expect(readFileSync(homeB, 'utf8')).toContain('newer in temp');
      expect(readFileSync(`${homeB}.replaced`, 'utf8')).toContain('older at home');
    } finally { await kaya(['stop', '--all', '--force'], undefined, env); }
  }, 30000);

  it('leaves a review alone while its older per-file server still runs, then brings it over', async () => {
    const { old, state, env } = await machine();
    const { file } = fixture(), { file: other } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const history = join(old, `${keyFor(file)}.history.json`);
    writeFileSync(history, JSON.stringify([{ role: 'you', id: 'n1', text: 'per-file note' }]));
    writeFileSync(join(old, `${keyFor(file)}.json`), JSON.stringify({ file, port: server.port, host: '127.0.0.1', pid: 1 }));
    try {
      await kaya(['open', other, '--no-open'], undefined, env);
      expect(existsSync(history)).toBe(true);
      expect((await kaya(['open', file, '--no-open'], undefined, env)).stdout).toContain(server.address());
      await server.close();
      expect((await kaya(['open', file, '--no-open'], undefined, env)).stdout).toContain(urlKeyFor(file));
      expect(readFileSync(join(state, `${keyFor(file)}.history.json`), 'utf8')).toContain('per-file note');
    } finally { await kaya(['stop', '--all', '--force'], undefined, env); }
  }, 30000);

  it('keeps a dated shared-server log in the state folder', async () => {
    expect(serverLogPath(new Date('2026-12-24T12:00:00Z'))).toBe(join(defaultTestState, 'server-2026-12-24.log'));
    const state = mkdtempSync(join(tmpdir(), 'kaya-log-state-'));
    tempDirs.push(state);
    const { file } = fixture();
    const env = { KAYA_STATE_DIR: state, KAYA_PORT: String(await freePort()) };
    const opened = await kaya(['open', file, '--no-open'], undefined, env);
    try {
      expect(opened.code).toBe(0);
      const logs = readdirSync(state).filter((name) => /^server-\d{4}-\d{2}-\d{2}\.log$/.test(name));
      expect(logs).toHaveLength(1);
      expect(readFileSync(join(state, logs[0]), 'utf8')).toContain('shared server');
    } finally { await kaya(['stop', '--all'], undefined, env); }
  }, 20000);
});

describe('one bad request never stops every review (fault 5)', () => {
  it('export of a moved file answers a clear error and the server keeps serving', async () => {
    const { directory, file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    renameSync(file, join(directory, 'moved.html'));
    const exported = await fetch(`${server.address()}__kaya/export`);
    expect(exported.status).toBe(404);
    expect((await exported.json()).error).toContain('artifact file could not be read');
    expect((await fetch(`${server.address()}__kaya/health`)).status).toBe(200);
  });

  it('a route that throws is answered with a 500 JSON error, not a crash', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const original = server.handle;
    server.handle = async () => { throw new Error('boom on purpose'); };
    const previous = console.error;
    let logged = '';
    console.error = (...args) => { logged += args.join(' '); };
    try {
      const response = await fetch(server.address());
      expect(response.status).toBe(500);
      expect((await response.json()).error).toBe('internal server error');
    } finally {
      console.error = previous;
      server.handle = original;
    }
    expect(logged).toContain('boom on purpose');
    expect((await fetch(server.address())).status).toBe(200);
  });
});

describe('hidden background tabs keep their unsent count (fault 6)', () => {
  it('a stale heartbeat no longer drops staged notes until sign-off or the three-minute fallback', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    await fetch(`${server.address()}__kaya/state?client=hidden&staged=2`);
    server.clients.set('hidden', Date.now() - 7000);
    server.sweepClients();
    expect(server.stagedCount()).toBe(2);
    expect((await (await fetch(`${server.address()}__kaya/health`)).json()).staged).toBe(2);
    // another tab's check-in does not drop the hidden tab's count either
    await fetch(`${server.address()}__kaya/state?client=other&staged=0`);
    expect(server.stagedCount()).toBe(2);
    // page unload signs off and clears the count at once
    await fetch(`${server.address()}__kaya/state?client=hidden&leaving=1`);
    expect(server.stagedCount()).toBe(0);
    // Chrome checks in once a minute from a hidden tab, so two minutes of
    // silence still counts; a tab that vanished stops blocking the end after three
    server.staged.set('gone', { n: 3, at: Date.now() - 2 * 60 * 1000 });
    server.sweepClients();
    expect(server.stagedCount()).toBe(3);
    server.staged.set('gone', { n: 3, at: Date.now() - 3 * 60 * 1000 - 1000 });
    server.sweepClients();
    expect(server.stagedCount()).toBe(0);
  });
});

describe('notes are refused after the review ended (fault 7)', () => {
  it('the server refuses feedback on an ended review, including the Send & End shape', async () => {
    const { file } = fixture();
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    await fetch(`${server.address()}__kaya/end`, { method: 'POST' });
    for (const payload of [
      { items: [{ text: 'after the end' }] },
      { items: [{ text: 'after the end again' }], endSession: true },
    ]) {
      const refused = await fetch(`${server.address()}__kaya/feedback`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      expect(refused.status).toBe(409);
      expect((await refused.json()).error).toContain('ended');
    }
    const state = await (await fetch(`${server.address()}__kaya/state`)).json();
    expect(state.history).toEqual([]);
  });

  it.skipIf(!chrome)('Cmd+Enter in the page does not send after the review ended', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main style="padding:40px">Page</main>
<script type="application/json" id="report"></script>
<script>
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await fetch('/__kaya/end', { method: 'POST' });
  await wait(1800);
  const input = document.querySelector('#kaya-convo [data-input]');
  input.disabled = false;
  input.value = 'sent after end by shortcut';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
  await wait(600);
  const st = await (await fetch('/__kaya/state')).json();
  document.getElementById('report').textContent = JSON.stringify({ history: (st.history || []).length, pending: document.querySelectorAll('#kaya-convo .kaya-pitem').length });
})();
</script></body></html>`);
    const report = JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1] || '{}');
    expect(report.history).toBe(0);
    expect(report.pending).toBe(0);
  }, 30000);
});

describe('an ended review says so in the conversation panel', () => {
  it.skipIf(!chrome)('shows the reason, keeps a half-typed note copyable, and clears on reopen', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main style="padding:40px">Page</main>
<script type="application/json" id="report"></script>
<script>
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(600);
  const input = document.querySelector('#kaya-convo [data-input]');
  const line = document.querySelector('#kaya-convo [data-endedline]');
  const send = document.querySelector('#kaya-convo [data-send]');
  const look = () => ({
    line: getComputedStyle(line).display !== 'none' ? line.textContent : '',
    value: input.value, disabled: input.disabled, readOnly: input.readOnly, sendDisabled: send.disabled
  });
  const before = look();
  input.value = 'half-typed note';
  await fetch('/__kaya/end', { method: 'POST' });
  await wait(1800);
  const ended = look();
  input.select();
  ended.selected = input.value.slice(input.selectionStart, input.selectionEnd);
  await fetch('/__kaya/reopen', { method: 'POST' });
  await wait(1800);
  document.getElementById('report').textContent = JSON.stringify({ before, ended, reopened: look() });
})();
</script></body></html>`);
    const report = JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1] || '{}');
    expect(report.before.line).toBe('');
    expect(report.ended.line).toBe('This review has ended. Your unsent note is kept here. Reopen the review to send it: run kaya <file> --reopen.');
    expect(report.ended).toMatchObject({ value: 'half-typed note', selected: 'half-typed note', disabled: false, readOnly: true, sendDisabled: true });
    expect(report.reopened).toMatchObject({ line: '', value: 'half-typed note', readOnly: false, sendDisabled: false });
  }, 30000);
});

describe('overlay keeps notes and reports failures (faults 2, 4, 10, 11)', () => {
  it.skipIf(!chrome)('holds back an artifact reload while a note box holds text', async () => {
    const dom = await servedDom(`<!doctype html><html data-kaya-annotate="on"><body><div id="box" style="margin:60px;padding:30px;border:1px solid #333">Box</div>
<script type="application/json" id="report"></script>
<script>
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const run = Number(localStorage.getItem('reproRun') || 0) + 1;
  localStorage.setItem('reproRun', String(run));
  const orig = window.fetch;
  window.fetch = async function(input, init){
    const url = String(input);
    const res = await orig(input, init);
    if (url.indexOf('/state?') !== -1) {
      const d = await res.json();
      const total = Number(sessionStorage.getItem('reproStateCalls') || 0) + 1;
      sessionStorage.setItem('reproStateCalls', String(total));
      d.fileMtime = total === 1 ? 100 : 200;
      return new Response(JSON.stringify(d), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return res;
  };
  await wait(600);
  if (run === 1) {
    const box = document.getElementById('box'); const r = box.getBoundingClientRect();
    box.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: r.left + 4, clientY: r.top + 4 }));
    await wait(100);
    document.querySelector('#kaya-pop [data-pop-input]').value = 'half-typed note';
    await wait(2200);
  }
  await wait(400);
  document.getElementById('report').textContent = JSON.stringify({
    run,
    popOpen: document.getElementById('kaya-pop').classList.contains('kaya-show'),
    popValue: document.querySelector('#kaya-pop [data-pop-input]').value
  });
})();
</script></body></html>`);
    const report = JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1] || '{}');
    expect(report.run).toBe(1);
    expect(report.popOpen).toBe(true);
    expect(report.popValue).toBe('half-typed note');
  }, 30000);

  it.skipIf(!chrome)('Escape does not discard text already typed in a note box', async () => {
    const dom = await servedDom(`<!doctype html><html data-kaya-annotate="on"><body><div id="box" style="margin:60px;padding:30px;border:1px solid #333">Box</div>
<script type="application/json" id="report"></script>
<script>
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(600);
  const box = document.getElementById('box'); const r = box.getBoundingClientRect();
  box.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: r.left + 4, clientY: r.top + 4 }));
  await wait(100);
  const input = document.querySelector('#kaya-pop [data-pop-input]');
  input.value = 'keep me on escape';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await wait(200);
  document.getElementById('report').textContent = JSON.stringify({
    popOpen: document.getElementById('kaya-pop').classList.contains('kaya-show'),
    popValue: input.value
  });
})();
</script></body></html>`);
    const report = JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1] || '{}');
    expect(report.popOpen).toBe(true);
    expect(report.popValue).toBe('keep me on escape');
  }, 30000);

  it.skipIf(!chrome)('a failed Send shows a visible notice that the note is kept, and Send again delivers it', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main style="padding:40px">Page</main>
<script type="application/json" id="report"></script>
<script>
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.reproFail = true;
  const orig = window.fetch;
  window.fetch = function(input, init){
    if (window.reproFail && String(input).indexOf('/feedback') !== -1) return Promise.reject(new TypeError('server down'));
    return orig(input, init);
  };
  await wait(600);
  document.querySelector('#kaya-convo [data-input]').value = 'a note kept locally';
  document.querySelector('#kaya-convo [data-send]').click();
  await wait(700);
  const conn = document.querySelector('#kaya-convo [data-connnotice]');
  const visible = conn && getComputedStyle(conn).display !== 'none';
  const notice = visible ? conn.textContent : '';
  const queued = document.querySelectorAll('#kaya-convo .kaya-pitem').length;
  window.reproFail = false;
  document.querySelector('#kaya-convo [data-send]').click();
  await wait(900);
  const after = conn && getComputedStyle(conn).display !== 'none' ? conn.textContent : '';
  const st = await (await orig('/__kaya/state')).json();
  document.getElementById('report').textContent = JSON.stringify({
    notice, queued, afterVisible: !!after,
    pendingAfter: document.querySelectorAll('#kaya-convo .kaya-pitem').length,
    history: (st.history || []).length
  });
})();
</script></body></html>`);
    const report = JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1] || '{}');
    expect(report.notice).toContain('Not delivered');
    expect(report.notice).toContain('still kept here');
    expect(report.queued).toBe(1);
    expect(report.notice).toContain('Press Send (or Send & End) again');
    expect(report.afterVisible).toBe(false);
    expect(report.pendingAfter).toBe(0);
    expect(report.history).toBe(1);
  }, 30000);

  it.skipIf(!chrome)('a failed check-in shows a visible notice and clears when the server is reachable again', async () => {
    const dom = await servedDom(`<!doctype html><html><body><main style="padding:40px">Page</main>
<script type="application/json" id="report"></script>
<script>
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  window.reproFail = true;
  const orig = window.fetch;
  window.fetch = function(input, init){
    if (window.reproFail && String(input).indexOf('/state?') !== -1) return Promise.reject(new TypeError('server down'));
    return orig(input, init);
  };
  await wait(1500);
  const conn = document.querySelector('#kaya-convo [data-connnotice]');
  const during = conn && getComputedStyle(conn).display !== 'none' ? conn.textContent : '';
  window.reproFail = false;
  await wait(1600);
  const after = conn && getComputedStyle(conn).display !== 'none' ? conn.textContent : '';
  document.getElementById('report').textContent = JSON.stringify({ during, after });
})();
</script></body></html>`);
    const report = JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1] || '{}');
    expect(report.during).toMatch(/Cannot reach the review server|could not be reached/);
    expect(report.during).toContain('still kept here');
    expect(report.after).toBe('');
  }, 30000);

  it.skipIf(!chrome)('shows an error on the page when an image over 5 MB is refused', async () => {
    const dom = await servedDom(`<!doctype html><html data-kaya-annotate="on"><body><div id="box" style="margin:60px;padding:30px;border:1px solid #333">Box</div>
<script type="application/json" id="report"></script>
<script>
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(600);
  const box = document.getElementById('box'); const r = box.getBoundingClientRect();
  box.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: r.left + 4, clientY: r.top + 4 }));
  await wait(150);
  const input = document.querySelector('#kaya-pop [data-pop-input]');
  const big = new File([new Uint8Array(5 * 1024 * 1024 + 200 * 1024)], 'big.png', { type: 'image/png' });
  const ev = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: { items: [{ kind: 'file', getAsFile: () => big }] } });
  input.dispatchEvent(ev);
  await wait(1200);
  const err = document.querySelector('#kaya-pop [data-pop-error]');
  document.getElementById('report').textContent = JSON.stringify({
    shown: err && getComputedStyle(err).display !== 'none',
    text: err ? err.textContent : ''
  });
})();
</script></body></html>`);
    const report = JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1] || '{}');
    expect(report.shown).toBe(true);
    expect(report.text).toMatch(/larger than 5 MB/);
  }, 30000);

  it.skipIf(!chrome)('adds the dark default only to pages with no background of their own', async () => {
    const page = (style) => `<!doctype html><html><head>${style ? `<style>${style}</style>` : ''}</head><body><main>Page</main>
<script type="application/json" id="report"></script>
<script>
window.addEventListener('load', () => setTimeout(() => {
  document.getElementById('report').textContent = JSON.stringify({
    html: getComputedStyle(document.documentElement).backgroundColor,
    body: getComputedStyle(document.body).backgroundColor
  });
}, 400));
</script></body></html>`;
    const reportOf = (dom) => JSON.parse((dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/) || [])[1] || '{}');
    const white = reportOf(await servedDom(page('body{background:#ffffff;color:#111}')));
    expect(white.body).toBe('rgb(255, 255, 255)');
    expect(white.html).not.toBe('rgb(11, 11, 11)');
    const plain = reportOf(await servedDom(page('')));
    expect(plain.html).toBe('rgb(11, 11, 11)');
    expect(plain.body).toBe('rgb(15, 15, 15)');
  }, 40000);

  const PAGE = (script) => `<!doctype html><html data-kaya-annotate="on"><body><div id="box" style="margin:60px;padding:30px;border:1px solid #333">Box</div>
<script type="application/json" id="report"></script>
<script>
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (sel) => document.querySelector(sel);
const shown = (el) => getComputedStyle(el).display !== 'none' ? el.textContent : '';
const report = (value) => { document.getElementById('report').textContent = JSON.stringify(value); };
const openBox = async () => {
  const r = box.getBoundingClientRect();
  box.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: r.left + 4, clientY: r.top + 4 }));
  await wait(100);
};
const drop = (el, sizes) => {
  const ev = new Event('drop', { bubbles: true, cancelable: true });
  const files = sizes.map((n) => new File([new Uint8Array(n)], 'x.png', { type: 'image/png' }));
  Object.defineProperty(ev, 'dataTransfer', { value: { items: files.map((f) => ({ kind: 'file', getAsFile: () => f })) } });
  el.dispatchEvent(ev);
};
const attached = async () => { while (!$('#kaya-pop [data-pop-att]').textContent) await wait(20); };
const orig = window.fetch;
(async () => { ${script} })();
</script></body></html>`;
  const reported = async (script, windowSize) => JSON.parse((await servedDom(PAGE(script), windowSize)).match(/id="report">([\s\S]*?)<\/script>/)[1] || '{}');
  // The page sees the artifact change on disk when window.changed is set.
  const SAVES = `
  const run = Number(sessionStorage.getItem('run') || 0) + 1; sessionStorage.setItem('run', run);
  window.fetch = async (input, init) => {
    const res = await orig(input, init);
    if (!String(input).includes('/state?client') || !res.ok) return res;
    const d = await res.json(); d.fileMtime = window.changed ? 200 : 100;
    return new Response(JSON.stringify(d), { status: 200 });
  };
  await wait(1500);
  if (run > 1) return report({ run, held: sessionStorage.getItem('held'), pending: document.querySelectorAll('#kaya-convo .kaya-pitem').length });`;

  it.skipIf(!chrome)('regression: sending a message does not reload away a half-typed note', async () => {
    const r = await reported(`${SAVES}
  await openBox();
  $('#kaya-pop [data-pop-input]').value = 'half-typed';
  window.changed = true;
  await wait(1400);
  $('#kaya-convo [data-input]').value = 'a message';
  $('#kaya-convo [data-send]').click();
  await wait(2000);
  report({ run, text: $('#kaya-pop [data-pop-input]').value, sent: (await (await orig('/__kaya/state')).json()).history.length });`);
    expect(r).toEqual({ run: 1, text: 'half-typed', sent: 1 });
  }, 30000);

  it.skipIf(!chrome)('regression: an image left in the composer with no text never holds a reload back', async () => {
    const r = await reported(`${SAVES}
  drop($('#kaya-convo [data-input]'), [1000]);
  await attached();
  $('#kaya-convo [data-send]').click();
  window.changed = true;
  await wait(2500);
  report({ run, reloaded: false });`);
    expect(r).toEqual({ run: 2, held: null, pending: 0 });
  }, 30000);

  it.skipIf(!chrome)('an image in an open note box holds the reload back until the box is cancelled', async () => {
    const r = await reported(`${SAVES}
  await openBox();
  drop($('#kaya-pop [data-pop-input]'), [1000]);
  await attached();
  window.changed = true;
  await wait(1500);
  sessionStorage.setItem('held', $('#kaya-pop [data-pop-att]').textContent.trim());
  $('#kaya-pop [data-pop-cancel]').click();
  await wait(2500);
  report({ run, reloaded: false });`);
    expect(r).toEqual({ run: 2, held: '\u00b7 1 image attached', pending: 0 });
  }, 30000);

  it.skipIf(!chrome)('an ended review counts typed text in the note box but not an image alone, and keeps the image when queued', async () => {
    const r = await reported(`
  await wait(600);
  const line = () => shown($('#kaya-convo [data-endedline]'));
  await openBox();
  $('#kaya-pop [data-pop-input]').value = 'half-typed';
  await orig('/__kaya/end', { method: 'POST' });
  await wait(1800);
  const typed = line();
  $('#kaya-pop [data-pop-cancel]').click();
  const cancelled = line();
  await openBox();
  const empty = line();
  drop($('#kaya-pop [data-pop-input]'), [1000]);
  await attached();
  await wait(1400);
  const image = line();
  $('#kaya-pop [data-pop-input]').value = 'with image';
  $('#kaya-pop [data-pop-queue]').click();
  const queued = line();
  $('#kaya-convo .kaya-pitem').click();
  const editing = line();
  $('#kaya-pop [data-pop-cancel]').click();
  await orig('/__kaya/reopen', { method: 'POST' });
  await wait(1800);
  const reopened = line();
  $('#kaya-convo [data-send]').click();
  await wait(800);
  report({ typed, cancelled, empty, image, queued, editing, reopened });`);
    const none = 'This review has ended. To reopen it, run kaya <file> --reopen.';
    const one = 'This review has ended. Your unsent note is kept here. Reopen the review to send it: run kaya <file> --reopen.';
    expect(r).toEqual({ typed: one, cancelled: none, empty: none, image: none, queued: one, editing: one, reopened: '' });
    const sent = activeServers.at(-1).queue;
    expect(sent).toHaveLength(1);
    expect(sent[0].attachments).toHaveLength(1);
  }, 30000);

  it.skipIf(!chrome)('regression: a refused image stays reported after check-ins and after another image succeeds', async () => {
    const r = await reported(`
  await wait(600);
  drop($('#kaya-convo [data-input]'), [6 * 1024 * 1024, 1000]);
  await wait(3000);
  const error = shown($('#kaya-convo [data-att-error]'));
  $('#kaya-convo [data-input]').value = 'with image';
  $('#kaya-convo [data-send]').click();
  await wait(800);
  report({ error });`);
    expect(r.error).toContain('larger than 5 MB');
    const sent = activeServers.at(-1).queue;
    expect(sent).toHaveLength(1);
    expect(sent[0].attachments).toHaveLength(1);
  }, 30000);

  it.skipIf(!chrome)('regression: with the panel folded, a failed send shows on the navbar and clears when the note is removed', async () => {
    const r = await reported(`
  await wait(600);
  $('#kaya-convo [data-convo-hide]').click();
  window.fetch = (input, init) => String(input).includes('/feedback') ? Promise.reject(new TypeError('down')) : orig(input, init);
  await openBox();
  const input = $('#kaya-pop [data-pop-input]');
  input.value = 'a note';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
  await wait(600);
  const failed = shown($('[data-convo-show]'));
  $('#kaya-convo .kaya-pi-x').click();
  report({ failed, after: shown($('[data-convo-show]')) });`, '1400,900');
    expect(r.failed).toContain('Not delivered');
    expect(r.after).toBe('Conversation');
  }, 30000);

  it.skipIf(!chrome)('regression: a send refused because the review ended says so, not that the server is unreachable', async () => {
    const r = await reported(`
  await wait(600);
  window.fetch = (input, init) => String(input).includes('/state?client') ? new Promise(() => {}) : orig(input, init);
  await orig('/__kaya/end?by=agent', { method: 'POST' });
  $('#kaya-convo [data-input]').value = 'too late';
  $('#kaya-convo [data-send]').click();
  await wait(600);
  report({ notice: shown($('#kaya-convo [data-connnotice]')), kept: document.querySelectorAll('#kaya-convo .kaya-pitem').length });`);
    expect(r.notice).toContain('this review had ended');
    expect(r.notice).not.toContain('reached');
    expect(r.kept).toBe(1);
  }, 30000);

  it.skipIf(!chrome)('regression: after a failed Send & End with nothing queued, pressing Send clears the notice', async () => {
    const r = await reported(`
  await wait(600);
  const notice = () => shown($('#kaya-convo [data-connnotice]'));
  window.fetch = (input, init) => String(input).includes('/feedback') ? Promise.reject(new TypeError('down')) : orig(input, init);
  $('#kaya-convo [data-end]').click();
  await wait(600);
  const failed = notice();
  window.fetch = orig;
  $('#kaya-convo [data-send]').click();
  await wait(200);
  report({ failed, after: notice() });`);
    expect(r.failed).toContain('Not delivered');
    expect(r.after).toBe('');
  }, 30000);

  it.skipIf(!chrome)('regression: images past ten on an edited note are refused with a message, however they got there', async () => {
    const r = await reported(`
  await wait(600);
  const label = $('#kaya-pop [data-pop-att]'), error = $('#kaya-pop [data-pop-error]');
  const until = async (text) => { while (!label.textContent.includes(text)) await wait(20); };
  const eight = Array(8).fill(1000), five = Array(5).fill(1000);
  await openBox();
  drop($('#kaya-pop [data-pop-input]'), eight);
  await until('8 images');
  $('#kaya-pop [data-pop-input]').value = 'many images';
  $('#kaya-pop [data-pop-queue]').click();
  const edit = () => $('#kaya-convo .kaya-pitem').click();
  edit();
  drop($('#kaya-pop [data-pop-input]'), five);
  await until('2 images');
  const pasted = shown(error);
  $('#kaya-pop [data-pop-cancel]').click();
  drop($('#kaya-convo [data-input]'), five);
  await until('5 images');
  edit();
  const opened = shown(error), kept = label.textContent;
  $('#kaya-pop [data-pop-queue]').click();
  $('#kaya-convo [data-send]').click();
  await wait(1000);
  report({ pasted, opened, kept });`);
    expect(r.pasted).toContain('up to 10 images');
    expect(r.opened).toContain('up to 10 images');
    expect(r.kept).toContain('2 images attached');
    expect(activeServers.at(-1).queue[0].attachments).toHaveLength(10);
  }, 30000);
});
