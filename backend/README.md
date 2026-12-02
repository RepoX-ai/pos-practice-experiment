# POS Practice Backend

This is an additive Express and SQLite API. The current frontend remains unchanged and continues using localStorage until a frontend integration is handled separately.

## Requirements

Node.js 20 or newer and npm.

## Start locally

From PowerShell:

    cd D:\Yung\pos-practice\backend
    npm.cmd install
    npm.cmd run migrate
    npm.cmd start

A local backend/.env is generated for development and ignored by Git. To recreate it, copy .env.example to .env and replace the secret values with long random strings. Production secrets belong in the hosting environment.

The server listens at http://127.0.0.1:3001. SQLite is stored at backend/data/pos-practice.sqlite. Migrations also run automatically when the server starts.

## Verify and test

In another PowerShell window:

    Invoke-RestMethod http://127.0.0.1:3001/api/health

A healthy response reports status ok and database connected.

Run backend tests with:

    npm.cmd test

Create the initial owner from PowerShell or Command Prompt in the backend folder:

    npm.cmd run create-owner

It asks for an email and a password (at least 12 characters, hidden while you type, typed twice). Only a bcrypt hash is stored; the password is never printed or logged, and there are no default credentials. It works once, while the database has no accounts. Afterwards, sign in with that email and password; the owner adds managers and cashiers with POST /api/users.

The same one-time setup is also available as POST /api/auth/bootstrap with the bootstrap token from backend/.env. See API.md for all request and response formats.
