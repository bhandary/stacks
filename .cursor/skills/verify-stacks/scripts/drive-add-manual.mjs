/**
 * Browser proof for the add-manual + edit-reload path in features/add-edit-book.md.
 * Signs in as test account A, saves a title without an ISBN, reloads, then
 * confirms the row in /api/books and in the scratch database.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const repoRoot = path.resolve(new URL(".", import.meta.url).pathname, "../../../..");
const statePath =
  process.env.STACKS_VERIFY_STATE || path.join(repoRoot, "artifacts/verify/current-run.env");

function readState(file) {
  const state = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line || !line.includes("=")) continue;
    const index = line.indexOf("=");
    state[line.slice(0, index)] = line.slice(index + 1);
  }
  return state;
}

if (!existsSync(statePath)) {
  console.error(`fail  no run state at ${statePath}`);
  process.exit(1);
}

const state = readState(statePath);
const base = state.AUTH_URL;
const evidenceDir = path.join(state.EVIDENCE_DIR, "add-edit-book");
mkdirSync(evidenceDir, { recursive: true });

const TITLE = "Shelf Card";
const AUTHOR = "Manual Author";

const evidence = {
  feature: "add-edit-book",
  subFeature: "add-manual",
  base,
  sha: state.SHA,
  database: state.DB_NAME,
  provider: "stacks-test-oidc",
  google: false,
  steps: [],
  artifacts: [],
};

function log(name, detail) {
  evidence.steps.push({ name, detail, at: new Date().toISOString() });
  console.log(`• ${name}: ${detail}`);
}

function publish(file) {
  evidence.artifacts.push(file);
  const mirror = "/opt/cursor/artifacts";
  if (existsSync(mirror)) {
    const destDir = path.join(mirror, "verify-stacks", state.RUN_ID, "add-edit-book");
    mkdirSync(destDir, { recursive: true });
    copyFileSync(file, path.join(destDir, path.basename(file)));
  }
}

function writeJson(name, value) {
  const file = path.join(evidenceDir, name);
  writeFileSync(file, JSON.stringify(value, null, 2));
  publish(file);
  return file;
}

async function shot(page, name) {
  const file = path.join(evidenceDir, name);
  await page.screenshot({ path: file, fullPage: true });
  publish(file);
  log("screenshot", file);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function query(sql) {
  return execFileSync(
    "psql",
    [state.DATABASE_URL, "-v", "ON_ERROR_STOP=1", "-At", "-F", "\t", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

async function booksFrom(page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/books");
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  });
}

async function sessionFrom(page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/auth/session");
    const body = await response.json().catch(() => null);
    return {
      status: response.status,
      email: body?.user?.email ?? null,
      name: body?.user?.name ?? null,
    };
  });
}

process.env.DISPLAY ||= ":1";
const browser = await chromium.launch({
  channel: "chrome",
  headless: false,
  args: ["--no-sandbox"],
});

try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.getByTestId("continue-test-alice").waitFor();
  await page.getByTestId("auth-unconfigured").waitFor();
  await shot(page, "00_login.png");
  log("login", "Test account A is offered");

  await page.getByTestId("continue-test-alice").click();
  await page.getByTestId("signed-in-as").waitFor();
  const who = await page.getByTestId("signed-in-as").innerText();
  assert(who.includes("alice@example.test"), `signed-in-as was ${who}`);
  await page.getByRole("heading", { name: "Project Hail Mary" }).waitFor();
  const session = await sessionFrom(page);
  writeJson("alice-session.json", session);
  assert(session.email === "alice@example.test", "alice session email mismatch");
  await shot(page, "01_alice_shelf.png");
  log("alice-shelf", who.trim());

  await page.getByTestId("add-book").click();
  await page.getByRole("dialog", { name: "Add a book" }).waitFor();
  await page.getByTestId("title-input").fill(TITLE);
  await page.getByTestId("author-input").fill(AUTHOR);
  await shot(page, "02_add_form.png");
  await page.getByTestId("save-book").click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: TITLE }).waitFor();
  const afterSave = await booksFrom(page);
  writeJson("books-after-save.json", afterSave);
  assert(afterSave.status === 200, `after-save /api/books status ${afterSave.status}`);
  const saved = (afterSave.body?.books ?? []).find((book) => book.title === TITLE);
  assert(saved, `${TITLE} missing from /api/books after save`);
  assert(!saved.isbn, `expected empty ISBN, got ${saved.isbn}`);
  assert(saved.author === AUTHOR, `author was ${saved.author}`);
  await shot(page, "03_after_save.png");
  log("add-manual", `Saved ${TITLE} by ${AUTHOR}`);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("signed-in-as").waitFor();
  await page.getByRole("heading", { name: TITLE }).waitFor();
  const afterReload = await booksFrom(page);
  writeJson("books-after-reload.json", afterReload);
  const reloaded = (afterReload.body?.books ?? []).find((book) => book.title === TITLE);
  assert(reloaded, `${TITLE} missing from /api/books after reload`);
  assert(reloaded.id === saved.id, `id changed across reload: ${saved.id} -> ${reloaded.id}`);
  await shot(page, "04_after_reload.png");
  log("reload", `${TITLE} still visible after full reload`);

  const rows = query(`
    SELECT u.email, b.title, coalesce(b.author, ''), coalesce(b.isbn, ''), b.is_example::text
    FROM books b
    JOIN users u ON u.id = b.owner_id
    WHERE b.title = '${TITLE.replace(/'/g, "''")}'
    ORDER BY u.email
  `);
  const rowFile = path.join(evidenceDir, "shelf-card-row.tsv");
  writeFileSync(rowFile, `${rows}\n`);
  publish(rowFile);
  assert(
    rows === `alice@example.test\t${TITLE}\t${AUTHOR}\t\tfalse`,
    `unexpected DB row:\n${rows}`,
  );
  log("database", `Postgres row for ${TITLE} owned by alice@example.test`);

  evidence.passed = true;
  const evidenceFile = writeJson("evidence.json", evidence);
  log("done", evidenceFile);
} catch (error) {
  evidence.passed = false;
  evidence.error = error instanceof Error ? error.message : String(error);
  try {
    const pages = browser.contexts().flatMap((ctx) => ctx.pages());
    if (pages[0]) await shot(pages[0], "failure.png");
  } catch {
    // The failure screenshot is best-effort.
  }
  writeJson("evidence.json", evidence);
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
}
