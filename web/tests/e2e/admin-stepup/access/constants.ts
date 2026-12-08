export const PORT = 4174;
export const ORIGIN = `http://127.0.0.1:${PORT}`;
export const DB = './data/e2e-access.db';
/** A throwaway RSA key; the server only ever sees its public half (preload.mjs). */
export const KEY_FILE = 'data/e2e-access-key.pem';
export const TEAM = 'e2e-team.cloudflareaccess.com';
export const AUD = 'e2e0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd';
export const EMAIL = 'owner@example.org';
