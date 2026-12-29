// Opens every built page in a headless Chrome and fails on script errors.
//
// A build that succeeds doesn't mean pages that work: two copies of
// vue-router once built fine and left visitors with a blank page. Renovate
// merges updates of the docs by itself, so CI has to look.
//
// Usage: bun check-pages.ts [dist]   (CHROME=/path/to/chrome if it isn't found)
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dist = resolve(process.argv[2] ?? ".vuepress/dist");
const chrome =
  process.env.CHROME ??
  ["/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => existsSync(p));
if (!chrome) throw new Error("No Chrome found. Set CHROME to its path.");

const pages = [...new Bun.Glob("**/*.html").scanSync(dist)].filter((p) => p !== "404.html").sort();
if (!pages.length) throw new Error(`No pages in ${dist}. Build the docs first.`);

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const file = Bun.file(join(dist, path.endsWith("/") ? `${path}index.html` : path));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});

const text = (html: string) =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;

async function check(page: string): Promise<string[]> {
  const url = new URL(page.replace(/index\.html$/, ""), server.url);
  const profile = await mkdtemp(join(tmpdir(), "check-pages-"));
  const run = Bun.spawn(
    [
      chrome!,
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-sandbox",
      "--enable-logging=stderr",
      "--virtual-time-budget=8000",
      `--user-data-dir=${profile}`,
      "--dump-dom",
      url.href,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  );
  const [dom, log] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  await run.exited;
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });

  const problems = log
    .split("\n")
    .filter((l) => l.includes(":CONSOLE") && l.includes(url.origin) && /Error|Uncaught|ydration/.test(l))
    .map((l) => l.replace(/^.*?CONSOLE[^\]]*\]\s*/, ""));
  // What the scripts leave on the page must be about what the server sent.
  const before = text(await Bun.file(join(dist, page)).text());
  const after = text(dom);
  if (after < before / 2) problems.push(`shows ${after} characters of text, but was built with ${before}`);
  return problems;
}

let failed = 0;
const queue = [...pages];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let page = queue.shift(); page; page = queue.shift()) {
      const problems = await check(page);
      if (!problems.length) continue;
      failed++;
      console.error(`${page}\n${[...new Set(problems)].map((p) => `  ${p}`).join("\n")}`);
    }
  }),
);
await server.stop(true);
console.log(`${pages.length - failed} of ${pages.length} pages work`);
process.exit(failed ? 1 : 0);
