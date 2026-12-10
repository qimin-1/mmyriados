#!/usr/bin/env node
/**
 * Creates a throwaway console account for the M4 browser gate, prints its
 * password on stdout, and does nothing else.
 *
 * A gate that measures the real console needs a real session, and the owner's
 * password is not something this repository should know. The account exists only
 * while the gate runs; `M4_USER`/`M4_PASS` are read from what this prints.
 */
import { randomBytes } from 'node:crypto';

const { hashPassword } = await import('@ai-town/vault-security');
const { Pool } = await import('pg');

const username = `m4gate_${Date.now().toString(36)}`;
const password = randomBytes(18).toString('base64url');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
// Same hash function the login route verifies with, so the account is a normal
// account rather than a bypass.
const hash = await hashPassword(password);
await pool.query(
  'INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3)',
  [username, hash, 'OWNER'],
);
await pool.end();
console.log(JSON.stringify({ username, password }));
