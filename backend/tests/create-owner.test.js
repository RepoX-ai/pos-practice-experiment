const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const request = require("supertest");
const bcrypt = require("bcryptjs");
const { openDatabase } = require("../db");
const { createApp } = require("../app");
const { createOwner, run, SetupError, ALREADY_SET_UP, NEEDS_TERMINAL } = require("../scripts/create-owner");

const config = { jwtSecret: "test-jwt-secret-that-is-long-enough-for-tests", adminBootstrapToken: "test-bootstrap-token-123456" };

// A pretend terminal: each prompt receives the next list of key chunks.
function fakeTerminal(prompts) {
  const input = new EventEmitter();
  input.isTTY = true;
  input.rawModes = [];
  input.setRawMode = (on) => { input.rawModes.push(on); return input; };
  input.setEncoding = () => input;
  input.pause = () => input;
  input.resume = () => {
    const chunks = prompts.shift() || [];
    let i = 0;
    const next = () => { if (i < chunks.length && input.listenerCount("data")) { input.emit("data", chunks[i++]); setImmediate(next); } };
    setImmediate(next);
    return input;
  };
  return input;
}
function capture() { const out = { text: "", write(s) { out.text += s; return true; } }; return out; }

test("create-owner stores only a bcrypt hash, and the owner can sign in", async () => {
  const db = openDatabase(":memory:");
  const app = createApp({ db, config });
  try {
    const input = fakeTerminal([["Owner@Example.TEST\r"], ["correct horse battery\r"], ["correct horse battery\r"]]);
    const output = capture(); const errors = capture();
    assert.equal(await run({ input, output, errorOutput: errors, db }), 0, errors.text);
    assert.match(output.text, /Owner account created for owner@example\.test\./);
    assert.ok(!output.text.includes("correct horse battery") && !errors.text.includes("correct horse battery"));
    assert.deepEqual(input.rawModes, [true, false, true, false, true, false]);   // terminal restored after every prompt

    const row = db.prepare("SELECT name, email, role, password_hash FROM users").get();
    assert.equal(row.role, "owner");
    assert.equal(row.email, "owner@example.test");
    assert.notEqual(row.password_hash, "correct horse battery");
    assert.match(row.password_hash, /^\$2[aby]\$12\$/);                          // bcrypt, cost 12
    assert.ok(bcrypt.compareSync("correct horse battery", row.password_hash));

    const login = await request(app).post("/api/auth/login").send({ email: "OWNER@example.test", password: "correct horse battery" }).expect(200);
    assert.equal(login.body.data.user.role, "owner");

    // One-time: a second run and the API setup are both refused
    const again = capture();
    assert.equal(await run({ input: fakeTerminal([]), output: capture(), errorOutput: again, db }), 1);
    assert.equal(again.text.trim(), ALREADY_SET_UP);
    await request(app).post("/api/auth/bootstrap").send({ bootstrapToken: config.adminBootstrapToken, name: "X", email: "x@example.test", password: "another-password-1" }).expect(409);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1);
  } finally { db.close(); }
});

test("create-owner re-asks bad input and never shows a password", async () => {
  const db = openDatabase(":memory:");
  const app = createApp({ db, config });
  try {
    const typed = ["short", "first-password-123", "different-pass-456", "real-password-789"];
    const input = fakeTerminal([
      ["not-an-email\r"],
      ["boss@cafe", ".test\r"],                                   // typed in two bursts
      ["short\r"],                                                // too short
      ["first-password-123\r"],
      ["different-pass-456\r"],                                   // does not match
      ["real-password-78", "\u001b[A", "9X\u007f\r"],             // arrow key ignored, X erased with Backspace
      ["real-password-789\r"],
    ]);
    const output = capture(); const errors = capture();
    assert.equal(await run({ input, output, errorOutput: errors, db }), 0, errors.text);
    assert.match(output.text, /boss@cafe\.test/);                 // the email is shown while typing
    assert.match(output.text, /That is not a valid email address\. Try again\./);
    assert.match(output.text, /must be 12 to 200 characters long\. Try again\./);
    assert.match(output.text, /The two passwords were different\. Try again\./);
    for (const secret of typed) assert.ok(!output.text.includes(secret) && !errors.text.includes(secret), "password text leaked: " + secret);
    await request(app).post("/api/auth/login").send({ email: "boss@cafe.test", password: "real-password-789" }).expect(200);
  } finally { db.close(); }
});

test("create-owner creates nothing on Ctrl+C, bad input or piped input", async () => {
  const db = openDatabase(":memory:");
  try {
    const input = fakeTerminal([["a@b.test\r"], ["\u0003"]]);
    const errors = capture();
    assert.equal(await run({ input, output: capture(), errorOutput: errors, db }), 1);
    assert.match(errors.text, /Cancelled\. Nothing was created\./);
    assert.equal(input.rawModes[input.rawModes.length - 1], false);

    const piped = new EventEmitter(); piped.isTTY = false;
    const pipedErrors = capture();
    assert.equal(await run({ input: piped, output: capture(), errorOutput: pipedErrors, db }), 1);
    assert.equal(pipedErrors.text.trim(), NEEDS_TERMINAL);

    await assert.rejects(createOwner(db, { email: "nope", password: "long-enough-pass" }), (e) => e instanceof SetupError && !e.message.includes("long-enough-pass"));
    await assert.rejects(createOwner(db, { email: "a@b.test", password: "tiny-pass" }), (e) => e instanceof SetupError && !e.message.includes("tiny-pass"));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);
  } finally { db.close(); }

  // The real command with piped input: refused before it touches any database
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "create-owner-"));
  try {
    const dbFile = path.join(dir, "should-not-exist.sqlite");
    const result = spawnSync(process.execPath, [path.join(__dirname, "..", "scripts", "create-owner.js")], {
      input: "evil@example.test\npassword-in-a-pipe\npassword-in-a-pipe\n",
      env: { ...process.env, DATABASE_PATH: dbFile }, encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), NEEDS_TERMINAL);
    assert.ok(!result.stdout.includes("password-in-a-pipe") && !result.stderr.includes("password-in-a-pipe"));
    assert.equal(fs.existsSync(dbFile), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
