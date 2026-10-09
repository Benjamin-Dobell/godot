import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [exportDirectory, puppeteerPackageJson, evidenceDirectory] = process.argv.slice(2);
if (!exportDirectory || !puppeteerPackageJson || !evidenceDirectory) {
  throw new Error('Usage: node verify.mjs <fresh-export-directory> <puppeteer-package.json> <new-evidence-directory>');
}

const root = path.resolve(exportDirectory);
const out = path.resolve(evidenceDirectory);
const puppeteer = createRequire(path.resolve(puppeteerPackageJson))('puppeteer');
const ResultPrefix = '[DummyDriverRegression] ';
const EngineArgumentsPrefix = '[DummyDriverEngineArgs] ';
const DeadlineMs = 45_000;
const PollMs = 100;
const CloseDeadlineMs = 5_000;
const startedAtMs = Date.now();
const report = { startedAtMs, exportDirectory: root, events: [], errors: [] };
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let browser;
let terminal = null;

const server = createServer(async (request, response) => {
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const file = path.resolve(root, '.' + pathname);
    if (!file.startsWith(root + path.sep)) throw new Error('Request is outside the authored export');
    const info = await stat(file);
    if (!info.isFile()) throw new Error('Requested export resource is not a file');
    const contentTypes = { '.html': 'text/html', '.js': 'application/javascript', '.wasm': 'application/wasm' };
    response.setHeader('Content-Type', contentTypes[path.extname(file)] ?? 'application/octet-stream');
    response.setHeader('Content-Length', info.size);
    createReadStream(file).pipe(response);
  } catch (error) {
    response.statusCode = 404;
    response.end(String(error));
  }
});

try {
  await mkdir(out, { recursive: true });
  report.artifacts = {};
  for (const file of ['index.wasm', 'index.side.wasm', 'index.pck']) {
    const data = await readFile(path.join(root, file));
    report.artifacts[file] = { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Regression server did not bind a TCP port');
  report.port = address.port;
  report.profile = await mkdtemp('/tmp/godot-dummy-driver-browser-');
  browser = await puppeteer.launch({
    headless: true,
    userDataDir: report.profile,
    protocolTimeout: CloseDeadlineMs,
  });
  report.browserPid = browser.process().pid;
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    let constructor;
    Object.defineProperty(window, 'Engine', {
      configurable: true,
      get: () => constructor,
      set: value => {
        constructor = new Proxy(value, {
          construct(target, args, newTarget) {
            const instance = Reflect.construct(target, args, newTarget);
            const original = instance.startGame;
            instance.startGame = function (override) {
              const configured = override?.args ?? args[0]?.args ?? [];
              if (!Array.isArray(configured) || configured.some(argument => typeof argument !== 'string')) {
                throw new Error('Unexpected Engine.startGame argument shape');
              }
              const separator = configured.findIndex(argument => argument === '--' || argument === '++');
              const index = separator < 0 ? configured.length : separator;
              const effective = [...configured.slice(0, index), '--audio-driver', 'Dummy', ...configured.slice(index)];
              console.log('[DummyDriverEngineArgs] ' + JSON.stringify(effective));
              return Reflect.apply(original, this, [{ ...override, args: effective }]);
            };
            return instance;
          },
        });
      },
    });
  });
  page.on('console', message => {
    const text = message.text();
    if (text.startsWith(EngineArgumentsPrefix)) report.actualEngineArguments = JSON.parse(text.slice(EngineArgumentsPrefix.length));
    if (!text.startsWith(ResultPrefix)) return;
    const value = JSON.parse(text.slice(ResultPrefix.length));
    report.events.push({ atMs: Date.now(), ...value });
    console.log(text);
    if (value.phase === 'passed' || value.phase === 'failed') terminal = value;
  });
  page.on('pageerror', error => report.errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${address.port}/index.html`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  while (!terminal && report.errors.length === 0 && Date.now() - startedAtMs < DeadlineMs) await sleep(PollMs);
  report.contractPassed = terminal?.phase === 'passed' && report.errors.length === 0;
  if (!terminal) report.failure = 'The actual driver fixture did not finish within its bounded runtime';
} catch (error) {
  report.failure = String(error.stack ?? error);
} finally {
  if (browser) {
    let closed = false;
    await Promise.race([
      browser.close().then(() => { closed = true; }).catch(error => report.errors.push(String(error))),
      sleep(CloseDeadlineMs),
    ]);
    if (!closed) browser.process()?.kill('SIGTERM');
    report.browserClosed = closed;
  }
  await new Promise(resolve => server.close(resolve));
  report.finishedAtMs = Date.now();
  // Explicit userDataDir and all evidence directories are preserved; no deletion.
  await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  console.log('[DummyDriverResult] ' + JSON.stringify(report));
  process.exitCode = report.contractPassed ? 0 : 1;
}
