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
    expect(html).toContain('<p><img src="figures/pipeline.png" alt="Pipeline diagram"></p>');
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

  it.each([
    ['a data address', '![a](data:image/png;base64,iVBORw0KGgo=)', 'src="data:image/png;base64,iVBORw0KGgo="'],
    ['an already encoded space', '![a](f/my%20chart.png)', 'src="f/my%20chart.png"'],
    ['a literal percent sign', '![a](f/100%.png)', 'src="f/100%25.png"'],
    ['parentheses in the file name', '![a](f/chart(1).png)', 'src="f/chart(1).png"'],
    ['an angle-bracket source with spaces', '![a](<f/my chart.png>)', 'src="f/my%20chart.png"'],
    ['double underscores in the file name', '![a](f/run__v1__cd.png)', 'src="f/run__v1__cd.png"'],
    ['brackets in the alt text', '![Drag [N]](a.png)', 'alt="Drag [N]"'],
    ['emphasis marks in the alt text', '![**Bold** x](a.png)', 'alt="**Bold** x"'],
    ['a code span in the alt text', '![`x" onerror="alert(1)`](a.png)', 'alt="x&quot; onerror=&quot;alert(1)"'],
    ['a single-quoted title', "![a](a.png 'My title')", 'title="My title"'],
    ['escaped quotes in a title', '![a](a.png "The \\"big\\" one")', 'title="The &quot;big&quot; one"'],
    ['link syntax in a title', '![a](a.png "see [x](y)")', 'title="see [x](y)"']
  ])('renders one intact picture for %s', (_name, source, attribute) => {
    const html = renderMarkdown(source);
    expect(html).toMatch(/^<p><img src="[^"<>]*" alt="[^"<>]*"(?: title="[^"<>]*")?><\/p>$/);
    expect(html).toContain(attribute);
  });

  it.each([
    ['address', (long) => [`![a](data:image/png;base64,${long})`, `<p><img src="data:image/png;base64,${long}" alt="a"></p>`]],
    ['parenthesised address', (long) => [`![a](f(${long}).png)`, `<p><img src="f(${long}).png" alt="a"></p>`]],
    ['alt text', (long) => [`![${long}](a.png)`, `<p><img src="a.png" alt="${long}"></p>`]],
    ['title', (long) => [`![a](a.png "${long}")`, `<p><img src="a.png" alt="a" title="${long}"></p>`]]
  ])('renders a picture with a 12 million character %s', (_name, build) => {
    const [source, expected] = build('A'.repeat(12_000_000));
    expect(renderMarkdown(source) === expected).toBe(true);
  }, 30000);

  it('keeps two pictures in one paragraph separate', () => {
    expect(renderMarkdown('![a](x__a.png) ![b](x__b.png)'))
      .toBe('<p><img src="x__a.png" alt="a"> <img src="x__b.png" alt="b"></p>');
  });

  it('leaves image syntax inside a code span as code', () => {
    expect(renderMarkdown('`![a](b.png)`')).toBe('<p><code>![a](b.png)</code></p>');
  });

  it('puts status and date badges on the text, not inside a picture', () => {
    const page = markdownDocument('![Status: draft Date: 2026](a.png)\n\nStatus: approved\n\nDate: 2027-01-02', 'Report');
    expect(page).toContain('alt="Status: draft Date: 2026"');
    expect(page).toContain('Status: <span class="kaya-badge kaya-ok">approved</span>');
    expect(page).toContain('Date: <span class="kaya-badge kaya-neutral">2027-01-02</span>');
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

  it.each([
    ['café.png', 'café.png'],
    ['my chart.png', 'my%20chart.png'],
    ['a&b.png', 'a&b.png'],
    ["it's.png", "it's.png"],
    ['100%.png', '100%.png']
  ])('inlines a picture named %s in the offline export', async (name, reference) => {
    const directory = scratchDirectory();
    writeFileSync(join(directory, name), Buffer.from(PIXEL_PNG, 'base64'));
    const file = join(directory, 'report.md');
    writeFileSync(file, `![Sample](${reference})\n`);
    const output = readFileSync(await exportHtml(file, join(directory, 'out.html')), 'utf8');
    expect(output).toContain(`<img src="data:image/png;base64,${PIXEL_PNG}"`);
  });

  it.skipIf(!chrome)('loads Markdown images and fits a wide one to the column in a real review page on a scratch port', async () => {
    const directory = scratchDirectory();
    const figures = join(directory, 'figures');
    mkdirSync(figures);
    writeFileSync(join(figures, 'pixel.png'), Buffer.from(PIXEL_PNG, 'base64'));
    const file = join(directory, 'report.md');
    writeFileSync(file, '# Report\n\n![Pixel](figures/pixel.png)\n\n![Wide](figures/wide%20chart(1).svg)\n');
    writeFileSync(join(figures, 'wide chart(1).svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="600"><rect width="2400" height="600"/></svg>');
    const harness = join(directory, 'harness.html');
    writeFileSync(harness, `<!doctype html><html><body>
<script type="application/json" id="report"></script>
<script>
const frame = document.createElement('iframe');
frame.addEventListener('load', () => setTimeout(() => {
  const doc = frame.contentDocument;
  const root = doc.querySelector('.kaya-md');
  const [img, wide] = doc.querySelectorAll('.kaya-md img');
  const box = wide.getBoundingClientRect();
  document.getElementById('report').textContent = JSON.stringify({
    src: img ? img.getAttribute('src') : null,
    naturalWidth: img ? img.naturalWidth : 0,
    wide: { natural: wide.naturalWidth, width: box.width, height: box.height, column: wide.parentElement.getBoundingClientRect().width },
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
    expect(report.wide.natural).toBe(2400);
    expect(report.wide.width).toBeGreaterThan(0);
    expect(report.wide.width).toBeLessThanOrEqual(report.wide.column);
    expect(report.wide.width / report.wide.height).toBeCloseTo(4, 1);
    expect(report.text).not.toContain('!');
    expect(report.text).toContain('Report');
  }, 30000);
});
