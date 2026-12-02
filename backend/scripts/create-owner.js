/* =====================================================================
   One-time setup: create the first owner account from the terminal.

   Run it from the backend folder, in PowerShell or Command Prompt:

       npm.cmd run create-owner

   - It works only while the database has no accounts yet, exactly like the
     /api/auth/bootstrap endpoint. After that, sign in instead; the owner can
     add managers and cashiers with POST /api/users.
   - It asks for an email and a password. The password is hidden while you
     type, is never printed or logged, and only its bcrypt hash is stored.
   - There are no default credentials.
   ===================================================================== */
const bcrypt = require("bcryptjs");
const { z } = require("zod");

const BCRYPT_ROUNDS = 12;          // same cost as the API's sign-up routes
const OWNER_NAME = "Owner";        // the users table needs a display name
const MAX_TRIES = 3;

// Same rules as /api/auth/bootstrap, so sign-in treats this account the same
const emailSchema = z.string().trim().email().max(254);
const passwordSchema = z.string().min(12).max(200);

const ALREADY_SET_UP = "An account already exists, so setup is finished. Sign in with that account instead.";
const NEEDS_TERMINAL = "This command needs a terminal window so it can hide your password while you type.\n"
  + "Run it in PowerShell or Command Prompt: cd D:\\Yung\\pos-practice\\backend, then npm.cmd run create-owner";

// An error meant for the person at the terminal (never contains the password)
class SetupError extends Error {}

function accountCount(db) {
  return db.prepare("SELECT COUNT(*) AS count FROM users").get().count;
}

// Validate, hash and save. Used by the command below and by the tests.
async function createOwner(db, { email, password, name = OWNER_NAME }) {
  const parsedEmail = emailSchema.safeParse(email);
  if (!parsedEmail.success) throw new SetupError("That is not a valid email address.");
  if (!passwordSchema.safeParse(password).success) throw new SetupError("The password must be 12 to 200 characters long.");
  if (accountCount(db) > 0) throw new SetupError(ALREADY_SET_UP);

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  // IMMEDIATE: take the write lock first, so a setup through the API at the
  // same moment cannot create a second owner.
  return db.transaction(() => {
    if (accountCount(db) > 0) throw new SetupError(ALREADY_SET_UP);
    const result = db.prepare(
      "INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'owner', ?)"
    ).run(name, parsedEmail.data.toLowerCase(), passwordHash, new Date().toISOString());
    return db.prepare("SELECT id, name, email, role FROM users WHERE id = ?").get(Number(result.lastInsertRowid));
  }).immediate();
}

/* Read one line from the terminal, key by key.
   hidden = true: nothing is shown while typing (like a password prompt).
   Works only on a real terminal (TTY); piped input is refused, so a password
   never has to sit in a file or in the shell history. */
function askLine(prompt, { hidden = false, input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    if (!input.isTTY || typeof input.setRawMode !== "function") {
      reject(new SetupError(NEEDS_TERMINAL));
      return;
    }
    let value = "";
    output.write(prompt);

    function finish(error) {
      input.removeListener("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\n");
      if (error) reject(error); else resolve(value);
    }
    function onData(chunk) {
      for (const char of String(chunk)) {
        if (char === "\u0003" || char === "\u0004") return finish(new SetupError("Cancelled. Nothing was created."));   // Ctrl+C, Ctrl+D
        if (char === "\r" || (char === "\n" && value !== "")) return finish();                                      // Enter
        if (char === "\u001b") return;                    // arrow keys and similar: ignore the rest of the key code
        if (char === "\b" || char === "\u007f") {         // Backspace
          if (value !== "") {
            value = Array.from(value).slice(0, -1).join("");
            if (!hidden) output.write("\b \b");
          }
          continue;
        }
        if (char < " ") continue;                         // other control keys
        value += char;
        if (!hidden) output.write(char);
      }
    }

    input.setEncoding("utf8");
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

async function askEmail(io) {
  for (let i = 0; i < MAX_TRIES; i += 1) {
    const email = (await askLine("Owner email: ", io)).trim();
    if (emailSchema.safeParse(email).success) return email;
    io.output.write("That is not a valid email address. Try again.\n");
  }
  throw new SetupError("No valid email after " + MAX_TRIES + " tries. Nothing was created.");
}

async function askPassword(io) {
  for (let i = 0; i < MAX_TRIES; i += 1) {
    const password = await askLine("Password (at least 12 characters, hidden while you type): ", { ...io, hidden: true });
    if (!passwordSchema.safeParse(password).success) {
      io.output.write("The password must be 12 to 200 characters long. Try again.\n");
      continue;
    }
    const again = await askLine("Type the same password again: ", { ...io, hidden: true });
    if (again === password) return password;
    io.output.write("The two passwords were different. Try again.\n");
  }
  throw new SetupError("No matching password after " + MAX_TRIES + " tries. Nothing was created.");
}

// The interactive command. db is opened here unless a test passes one in.
async function run({ input = process.stdin, output = process.stdout, errorOutput = process.stderr, db = null } = {}) {
  const io = { input, output };
  let ownDb = null;
  try {
    if (!input.isTTY || typeof input.setRawMode !== "function") throw new SetupError(NEEDS_TERMINAL);
    if (!db) {
      const config = require("../config");
      const { openDatabase } = require("../db");
      ownDb = openDatabase(config.databasePath);   // also applies pending migrations, like npm start
      db = ownDb;
    }
    if (accountCount(db) > 0) throw new SetupError(ALREADY_SET_UP);

    output.write("Create the owner account for the POS backend (one-time setup).\n");
    const email = await askEmail(io);
    const user = await createOwner(db, { email, password: await askPassword(io) });
    output.write(`Owner account created for ${user.email}.\n`
      + "Sign in with this email and the password you just typed (AI Team page, or POST /api/auth/login).\n");
    return 0;
  } catch (error) {
    // Messages never include the password: SetupError texts are fixed, and
    // the password is never put into any other error.
    errorOutput.write((error instanceof SetupError ? error.message : "Setup failed: " + error.message) + "\n");
    return 1;
  } finally {
    if (ownDb) ownDb.close();
  }
}

if (require.main === module) {
  run().then((code) => { process.exitCode = code; });
}

module.exports = { createOwner, askLine, run, SetupError, ALREADY_SET_UP, NEEDS_TERMINAL };
