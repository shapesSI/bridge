"use strict";

// Everything an agent writes leaves this computer without secrets. All values
// here are made up; the ones with a known beginning are put together at run time.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cleanWords, cleanError } = require("../src/clean-words");
const { story, claudeSteps, codexSteps, commandName } = require("../src/live-steps");
const { fixture, reaches, finished, SCOPE } = require("./fixtures/claude-session");

const made = (...parts) => parts.join("");
const MIXED = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const KEY_LINES = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAE", "bm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQy", "-----END OPENSSH PRIVATE KEY-----"];

// [the text, what must be gone from it]
const SECRETS = [
  // by the name in front
  ["The password is Blue-Kettle-42.", "Blue-Kettle-42"], ["password: hunter2x", "hunter2x"], ["**Password:** Zebra!77", "Zebra!77"], ["Password: `tiger lily 9`", "tiger lily 9"],
  ["I changed the password to \"openthedoor\"", "openthedoor"], ["The password for the admin is \"Zebra!77\"", "Zebra!77"], ["password = correct horse battery staple", "battery"], ["Password:\n```\nZebra!77\n```", "Zebra!77"],
  ["The password was changed from Zebra!77 to Kettle#19", "Kettle#19"], ["Passwords:\n- admin: Zebra!77\n- guest: Kettle#19", "Kettle#19"], ["| User | Password |\n|---|---|\n| admin | Zebra77 |", "Zebra77"], ["credentials: admin / Zebra!77", "Zebra!77"],
  ["DB_PASSWORD=abcdefgh", "abcdefgh"], ["export API_KEY='abc def ghij'", "abc def ghij"], ['{"clientSecret": "qwertyuiop"}', "qwertyuiop"], ['{"password":"x\\"y z9"}', "z9"], ["The API key (abc123def456ghi789) works", "abc123def456ghi789"], ["token: abcd-efgh-1234", "efgh"],
  ["Mein Passwort: Fisch-Suppe7", "Fisch-Suppe7"], ["The PIN is 4829.", "4829"], ["Your verification code is 482 913", "482 913"], ["Use device code WXYZ-9876", "WXYZ-9876"],
  ["Backup codes:\n- a1b2-c3d4\n- e5f6-g7h8\n\nKeep them.", "e5f6"], ["Recovery codes: a1b2-c3d4, kfjw-qplz", "kfjw"], ["**Backup codes**\n```\n1234 5678\n8765 4321\n```", "8765"], ["Your recovery codes:\n1. a1b2c3d4e5\n2. f6g7h8i9j0", "f6g7h8i9j0"],
  ["backup code: 111222 333", "333"], ["login code: Plum7fig&3", "&3"], ["Backup codes: 111222 333, 444555 666", "666"],
  // by the name behind
  ["I used \"abc123\" as the password", "abc123"], ["I entered 482913 as the verification code", "482913"], ["Log in with dana / abc123", "abc123"],
  ["Seed phrase: apple river stone cloud tiger lemon chair bread ocean light green house", "tiger lemon"],
  // by its own look
  [made("sk-", "proj-", MIXED), MIXED], [made("sk", "-abcdefghijklmnop"), "abcdefghijklmnop"], [made("sk_", "live_", MIXED), MIXED], [made("wh", "sec_", MIXED), MIXED], [made("gh", "p_", MIXED), MIXED], [made("github", "_pat_", MIXED), MIXED], [made("gl", "pat-", MIXED), MIXED],
  [made("xo", "xb-", "1234567890-", MIXED), MIXED], [made("AK", "IA", "ABCDEFGHIJKLMNOP"), "ABCDEFGHIJKLMNOP"], [made("AI", "za", MIXED), MIXED], [made("np", "m_", MIXED), MIXED], [made("h", "f_", MIXED), MIXED],
  [made("ey", "JhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0In0.", MIXED), MIXED], [`It printed ${MIXED}.`, MIXED],
  [KEY_LINES.join("\n"), KEY_LINES[1]], [KEY_LINES.slice(0, 3).join("\n"), KEY_LINES[2]], [KEY_LINES.slice(0, 3).join("\\n"), KEY_LINES[2]], [KEY_LINES.slice(0, 3).map((line) => `> ${line}`).join("\n"), KEY_LINES[2]],
  // in a link or a command
  ["https://app.example.com/auth/callback?code=4/0AbCdEf&state=xyz", "4/0AbCdEf"], ["https://example.com/login?token=abcdef123456", "abcdef123456"], ["https://example.com/#access_token=abcdef&x=1", "abcdef"], ["myapp://callback?code=abcdef", "abcdef"],
  ["https://example.com/magic-link/9f8a7b6c5d4e3f2a1b0c", "9f8a7b6c5d4e3f2a1b0c"], ["https://example.com/f.zip?X-Amz-Signature=0123abcd4567&x=1", "0123abcd4567"],
  ["postgres://admin:s3cr3tpw@db.example.com/app", "s3cr3tpw"], ["postgres://admin:p@ss/w0rd@db.example.com/app", "w0rd"], ["curl -u admin:letmein https://example.com", "letmein"], ["mysql -u root -pZebra!77 shop", "Zebra!77"], ["tool --password letmein99", "letmein99"], ["curl -b \"sid=abcdef123\" http://localhost:3000", "abcdef123"],
  ["Authorization: Bearer abcdefgh12345678", "abcdefgh12345678"], ["curl -H 'Authorization: Basic YWRtaW46cGFzcw=='", "YWRtaW46cGFzcw"], ["Cookie: session=abcd1234; theme=dark", "abcd1234"],
];

const ORDINARY = [
  "I read docs/local-agents.md and changed src/live-steps.js:192.", "The password is stored in the keychain.", "Password: required, at least 8 characters", "The password reset page works, 45 of 45 tests pass.",
  "I moved the API key to an environment variable.", "Set API_KEY=$API_KEY in your shell.", "The API key is wrong.", "The session token expires after 30 days.", "The secret is never logged.", "Secret: stored in the keychain", "password: ********", "I set `API_KEY` to `<your key>`.",
  "const password = req.body.password;", "const token = await getToken();", "apiKey: string;", "this.apiKey = apiKey;", "The private key: ~/.ssh/id_ed25519", "docker run -v $(pwd):/app node", "I used max_tokens=4096.", "The design token is `space-4`.", "sort key: created_at",
  "Commit 0123456789abcdef0123456789abcdef01234567 is on main.", "The task id is 6f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0.", "sha256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "Write to dana@example.com, Dana knows.", "components/settings/account/notification-preferences-section-header.tsx", "Token.swift:42 and Password.tsx changed", "Installed sk-learn-contrib.", "Status code: 200, error code: 100601", "Backup codes:\n- shown once after sign-up\n- stored as a hash", "Verification codes expire after 10 minutes", "I used bcrypt as the password hash", "I used `password_hash` as the password column", "curl -b cookies.txt http://localhost", "Log in with GitHub / Google", "Fixed the login in 3 files, +120/-8.",
  "https://github.com/example/project/pull/92/files#diff-12", "https://example.com/docs/authentication?tab=node&lang=en", "https://docs.example.com/document/d/1a2B3c4D5e6F7g8H9i0J1k2L3m4N/edit",
  "# Title\n\n- one\n- two\n\n```sh\nnpm test\n```\n\n| Key | Default |\n|---|---|\n| `max_tokens` | 4096 |\n", `| a | b |\n|${"-".repeat(80)}|${"-".repeat(70)}|`, "  two  spaces\n\n and lines ",
];

test("passwords, keys, tokens, sign-in links and private keys go", () => {
  for (const [text, secret] of SECRETS) {
    const clean = cleanWords(text);
    assert.ok(!clean.includes(secret) && clean.includes("[redacted]"), `${text} -> ${clean}`);
    assert.equal(cleanWords(clean), clean, "cleaned twice is cleaned once");
    assert.ok(!cleanError(text).includes(secret), `error: ${text}`);
  }
});

test("ordinary words, code, file names, ids, addresses and Markdown stay as they are", () => {
  for (const text of ORDINARY) assert.equal(cleanWords(text), text);
  for (const nothing of [undefined, null, 5, {}, ""]) assert.equal(cleanWords(nothing), "");
});

test("the home folder is ~, and file names stay", () => {
  for (const [text, clean] of [
    ["See /Users/dana/old-plans/notes.md.", "See ~/old-plans/notes.md."], ["`/Users/dana/old-plans`", "`~/old-plans`"], ["cd /Users/dana && ls", "cd ~ && ls"], ["/home/dana/app/x.py", "~/app/x.py"], ["[a](/Users/dana.b/a.md:12)", "[a](~/a.md:12)"],
    ["C:\\Users\\dana\\plans\\a.txt", "~\\plans\\a.txt"], ["C:\\\\Users\\\\dana\\\\plans", "~\\\\plans"], ["/Users/Shared/x", "/Users/Shared/x"], ["https://example.com/home/news/today", "https://example.com/home/news/today"],
  ]) assert.equal(cleanWords(text), clean);
  assert.equal(cleanWords(`In ${path.join(os.homedir(), "my plans", "a.md")}`), `In ${path.join("~", "my plans", "a.md")}`);
});

test("an error is one short line, without e-mail addresses too", () => {
  assert.equal(cleanError("Failed for dana@example.com at /Users/dana/x\n  token=abc"), "Failed for [email] at ~/x token=[redacted]");
  assert.equal(cleanError(`${"word ".repeat(100)}`).length, 300);
  assert.equal(cleanError(undefined), "");
});

test("long and hostile text takes no time", () => {
  for (const part of ["a", "the password for ", "password \"", "a://b:", "-----BEGIN PRIVATE KEY-----\n", "key_", "/Users/", "password:\n", "seed phrase ", "&token=", "Aa1/", "_", "-", "\\", "| password |\n", "- a: b\n", "login ", "eyJabcdefgh.", "backup codes a1b2c3 ", "recovery codes:\n- abcd1234\n", "used \"a ", "log in with a/", "curl -b "]) {
    const began = Date.now();
    cleanWords(part.repeat(Math.ceil(65536 / part.length)));
    assert.ok(Date.now() - began < 3000, JSON.stringify(part));
  }
});

// --- On its way to a chat ---------------------------------------------------------

const stream = (event) => ({ type: "stream_event", event, parent_tool_use_id: null });
const use = (id, name, input) => ({ type: "assistant", message: { id: "m", model: "x", content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null });
function told(make, events, look) {
  const own = story(), news = [], maker = make((change) => { own.put(change); news.push(own.news(change.id)); look?.(own.view()); }, { cwd: "/work" });
  for (const event of events) maker.event(event);
  return { ...own.view(), news };
}

test("a secret that arrives in two parts is found, wherever it is cut", () => {
  for (const [secret, text] of [["Zebra!77", "I set it up. The password is Zebra!77 for now."], [MIXED, `Use ${made("gh", "p_", MIXED)} there.`], [KEY_LINES[1], `Here:\n${KEY_LINES.join("\n")}\nDone.`], ["dana", "It is in /Users/dana/old-plans now."]]) {
    for (let cut = 1; cut < text.length; cut++) {
      const seen = [], parts = [text.slice(0, cut), text.slice(cut)];
      const claude = told(claudeSteps, [
        stream({ type: "message_start", message: { id: "m1" } }), stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        ...parts.map((part) => stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } })), stream({ type: "content_block_stop", index: 0 }),
      ], (view) => seen.push(view));
      const codex = told(codexSteps, [...parts.map((part) => ({ type: "item.text", item_id: "i1", text: part })), { type: "item.completed", item: { id: "i1", type: "agent_message", text } }], (view) => seen.push(view));
      assert.ok(!JSON.stringify(seen).includes(secret));
      assert.deepEqual([claude, codex].map(({ said }) => said.map((piece) => piece.text)), [[cleanWords(text)], [cleanWords(text)]]);
    }
  }
});

test("a limit never leaves half a secret, in words and in steps", () => {
  const secret = made("gh", "p_", MIXED), whole = (id, text) => ({ type: "assistant", message: { id, model: "x", content: [{ type: "text", text }] } });
  for (let before = 3950; before < 4002; before++) assert.doesNotMatch(told(claudeSteps, [whole("m1", `${"x".repeat(before)} ${secret}`)]).said[0].text, /gh|p_|a1B/);
  for (let before = 100; before < 320; before++) {
    const view = told(claudeSteps, [use("t1", "Bash", { command: "true", description: `${"y ".repeat(before / 2)}${secret}` })]);
    assert.doesNotMatch(JSON.stringify([view.steps, view.news]), /gh|p_|a1B/);
  }
  // What went before it can be long, and be gone afterwards.
  const view = told(claudeSteps, [use("t1", "Bash", { command: "true", description: `${made("gh", "p_", "a1B2".repeat(65))} and password Zebra!77zebra!77zebra!77` })]);
  assert.doesNotMatch(JSON.stringify([view.steps, view.news]), /a1B|Zeb/);
});

test("a step's few words are clean, and a command without a description shows its program", () => {
  const { steps, news } = told(claudeSteps, [
    use("t1", "Bash", { command: "true", description: "Log in with password Zebra!77 from /Users/dana/old-plans/login.md" }),
    use("t2", "Read", { file_path: "/Users/dana/old-plans/notes.md" }),
    use("t3", "Bash", { command: "DB_PASSWORD=\"my kettle word\" npm test" }),
  ]);
  assert.deepEqual(steps.map((step) => step.text), ["Log in with password [redacted] from ~/old-plans/login.md", "Reading notes.md", "Running npm"]);
  assert.deepEqual(news.filter(Boolean).map(([now]) => now), steps.map((step) => step.text));
  assert.equal(commandName("bash -lc \"TOKEN=abc A='b c' node a.js\""), "Running node");
  assert.equal(commandName("git status"), "Running git");
  assert.equal(commandName("PASSWORD=ab\\ cd psql"), "Running psql");
});

test("a job's status, answer, session and story are clean; its owner's own feed is not changed", async (t) => {
  const f = fixture(t), token = made("gh", "p_", MIXED), task = `work:300 The password is Zebra!77 and the token is ${token} in /Users/dana/old-plans for dana@example.com`;
  const run = await f.start(task);
  await reaches(f, run.job_id, (status) => status.activity?.text.startsWith("Step of"));
  const during = f.codex.publicStatus(run.job_id);
  const over = await finished(f, run.job_id), session = await f.codex.sessionStatus({ agentSessionId: run.agent_session_id, sessionScope: SCOPE });
  assert.equal(over.final, "answer to work:300 The password is [redacted] and the token is [redacted] in ~/old-plans for dana@example.com");
  assert.equal(session.last_turn.final, over.final);
  assert.match(during.activity.text, /^Step of work:300 The password is \[redacted\]/);
  const story = f.codex.jobStory(run.job_id);
  for (const value of [during, over, session, story]) assert.ok(!["Zebra", MIXED, "/Users/dana"].some((secret) => JSON.stringify(value).includes(secret)), JSON.stringify(value));
  assert.match(JSON.stringify(await f.codex.liveSteps({ jobId: run.job_id })), /Zebra!77/);
});

test("an action that wasn't allowed is named without a secret, and a long answer is cut after it is clean", async (t) => {
  const f = fixture(t), secret = made("gh", "p_", MIXED);
  const run = await f.start(`say ${"x".repeat(7950)} ${secret} ${"y ".repeat(300)}`);
  assert.doesNotMatch((await finished(f, run.job_id)).final, /gh|p_|a1B/);
});
