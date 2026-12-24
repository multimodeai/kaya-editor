import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportHtml } from '../src/export.js';
import { markdownDocument, renderMarkdown } from '../src/markdown.js';
import { browserCommand } from '../src/mermaid.js';
import { KayaReviewServer } from '../src/server.js';

const activeServers = [];
const tempDirs = [];
const chrome = browserCommand();
const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map((server) => server.close()));
  tempDirs.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

function scratchDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'kaya-markdown-'));
  tempDirs.push(directory);
  return directory;
}

describe('Markdown images', () => {
  it('renders an image with alt text and a relative source', () => {
    const html = renderMarkdown('![Pipeline diagram](figures/pipeline.png)');
    expect(html).toContain('<p class="kaya-img-block"><img src="figures/pipeline.png" alt="Pipeline diagram"></p>');
    expect(html).not.toContain('!');
  });

  it('renders an image title and escapes alt and title text', () => {
    const html = renderMarkdown('![A "quoted" & <tag>](figures/sample.png "Title <b> & \'x\'")');
    expect(html).toContain('src="figures/sample.png"');
    expect(html).toContain('alt="A &quot;quoted&quot; &amp; &lt;tag&gt;"');
    expect(html).toContain('title="Title &lt;b&gt; &amp; &#39;x&#39;"');
  });

  it('renders an image inside a link as the linked picture', () => {
    const html = renderMarkdown('[![Logo](figures/logo.png)](https://example.com/home)');
    expect(html).toContain('<a href="https://example.com/home" target="_blank" rel="noopener">');
    expect(html).toContain('<img src="figures/logo.png" alt="Logo">');
    expect(html).not.toContain('!');
  });

  it('keeps an image that shares a paragraph with text inline', () => {
    const html = renderMarkdown('See ![Small chart](figures/chart.png) for details.');
    expect(html).toBe('<p>See <img src="figures/chart.png" alt="Small chart"> for details.</p>');
  });

  it('refuses unsafe URL schemes in images and links', () => {
    for (const source of [
      '![Bad](javascript:alert)',
      '![Bad](JaVaScRiPt:alert)',
      '![Bad](data:text/html,payload)',
      '![Bad](vbscript:payload)',
      '![Bad](file:///tmp/picture.png)'
    ]) {
      const html = renderMarkdown(source);
      expect(html).not.toContain('<img');
      expect(html).not.toContain('!');
      expect(html).not.toMatch(/javascript:|vbscript:|data:|file:/i);
    }
    const link = renderMarkdown('[Bad](javascript:alert)');
    expect(link).not.toContain('<a ');
    expect(link).not.toMatch(/javascript:/i);
  });

  it('sizes images to the page width without stretching them', () => {
    const page = markdownDocument('![Large](figures/large.png)', 'Report');
    expect(page).toContain('.kaya-md img{max-width:100%;height:auto}');
    expect(page).toContain('.kaya-md p.kaya-img-block img{display:block;max-width:100%;height:auto}');
  });

  it('inlines local Markdown images in the offline export', async () => {
    const directory = scratchDirectory();
    const figures = join(directory, 'figures');
    mkdirSync(figures);
    writeFileSync(join(figures, 'sample.png'), Buffer.from(PIXEL_PNG, 'base64'));
    const file = join(directory, 'report.md');
    writeFileSync(file, '# Report\n\n![Sample](figures/sample.png)\n');
    const outFile = join(directory, 'report.offline.html');
    await exportHtml(file, outFile);
    const output = readFileSync(outFile, 'utf8');
    expect(output).toContain('<img src="data:image/png;base64,');
    expect(output).not.toContain('src="figures/sample.png"');
  });

  it.skipIf(!chrome)('loads a Markdown image in a real review page on a scratch port', async () => {
    const directory = scratchDirectory();
    const figures = join(directory, 'figures');
    mkdirSync(figures);
    writeFileSync(join(figures, 'pixel.png'), Buffer.from(PIXEL_PNG, 'base64'));
    const file = join(directory, 'report.md');
    writeFileSync(file, '# Report\n\n![Pixel](figures/pixel.png)\n');
    const harness = join(directory, 'harness.html');
    writeFileSync(harness, `<!doctype html><html><body>
<script type="application/json" id="report"></script>
<script>
const frame = document.createElement('iframe');
frame.addEventListener('load', () => setTimeout(() => {
  const doc = frame.contentDocument;
  const root = doc.querySelector('.kaya-md');
  const img = doc.querySelector('.kaya-md img');
  document.getElementById('report').textContent = JSON.stringify({
    src: img ? img.getAttribute('src') : null,
    naturalWidth: img ? img.naturalWidth : 0,
    text: root ? root.textContent : ''
  });
}, 1000));
frame.src = '/';
document.body.appendChild(frame);
</script></body></html>`);
    const server = new KayaReviewServer(file);
    activeServers.push(server);
    await server.start();
    const dom = await new Promise((resolveDom, rejectDom) => {
      const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-sandbox', '--disable-extensions',
        '--virtual-time-budget=10000', `--user-data-dir=${join(directory, 'profile')}`, '--dump-dom', `${server.address()}harness.html`],
        { stdio: ['ignore', 'pipe', 'ignore'] });
      let output = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.on('error', rejectDom);
      child.on('close', () => resolveDom(output));
    });
    const report = JSON.parse(dom.match(/<script type="application\/json" id="report">([\s\S]*?)<\/script>/)[1]);
    expect(report.src).toBe('figures/pixel.png');
    expect(report.naturalWidth).toBeGreaterThan(0);
    expect(report.text).not.toContain('!');
    expect(report.text).toContain('Report');
  }, 30000);
});
