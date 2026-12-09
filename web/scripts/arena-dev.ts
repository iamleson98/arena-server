// Runs a local arena-server for the play UI (development and the arena e2e). It writes a dev
// configuration next to its keys in `data/arena-dev/` (an Ed25519 ticket key whose public half is
// in the arena keyring under the kid `portal-dev`, the portal's device hash key, a self-signed
// certificate, a resume key, the REST API key), allows the portal origins and starts the `arena`
// binary, built from the Rust workspace at the repository root, in the foreground. The REST API
// (`/api/v1`, for the sync jobs) is on the admin port; `--memory` has no store and so no API.
//
//   node scripts/arena-dev.ts [--build] [--fresh] [--memory] [--port 4190]
//                             [--origin http://localhost:3003] [--dir data/arena-dev]
//
// Then start the portal with the lines it prints (the dev server proxies `/__arena` to the
// arena's TLS port, so the browser never sees the self-signed certificate; the portal signs
// tickets at `POST /api/play/ticket` with the dev key):
//
//   ORIGIN=http://localhost:3003 AUTH_INSECURE_DEV_COOKIES=true PUBLIC_ARENA_URL=/__arena \
//   ARENA_DEV_PROXY=https://127.0.0.1:4190 ARENA_TICKET_KID=portal-dev \
//   ARENA_TICKET_KEY_FILE=data/arena-dev/ticket-ed25519.pem \
//   DEVICE_HASH_KEY_FILE=data/arena-dev/device-hash.key \
//   ARENA_API_URL=http://127.0.0.1:4191 ARENA_API_KEY_FILE=data/arena-dev/api.key \
//   SYNC_ENABLED=true bun run dev
//
// and sign in with two accounts whose email is verified, in two browser profiles (or a private
// window): `bun run seed:demo` makes `demo_player@demo.test` (password `demo-password-2026`),
// a second one signs up at /signup (the link lands in `data/outbox/`).
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const WEB = path.resolve(import.meta.dirname, '..');
const ARENA_REPO = path.resolve(process.env.ARENA_SERVER_DIR ?? path.join(WEB, '..'));
const ARENA_BINARY = path.join(ARENA_REPO, 'target/release/arena');
const KID = 'portal-dev';

const { values } = parseArgs({
	options: {
		build: { type: 'boolean', default: false },
		fresh: { type: 'boolean', default: false },
		memory: { type: 'boolean', default: false },
		port: { type: 'string', default: '4190' },
		origin: { type: 'string', multiple: true },
		dir: { type: 'string', default: 'data/arena-dev' }
	}
});

const dir = path.resolve(WEB, values.dir);
const wsPort = Number(values.port);
if (!Number.isInteger(wsPort) || wsPort < 1024 || wsPort > 65_534) {
	throw new Error('--port must be a free port between 1024 and 65534');
}
const origins = values.origin ?? ['http://localhost:3003', 'http://127.0.0.1:3003'];

if (values.build) {
	execFileSync('cargo', ['build', '--release', '-p', 'arena-server'], {
		cwd: ARENA_REPO,
		stdio: 'inherit'
	});
}
if (!existsSync(ARENA_BINARY)) {
	console.error(
		`arena binary not found at ${ARENA_BINARY}\n` +
			`build it: (cd ${ARENA_REPO} && cargo build --release -p arena-server), or pass --build`
	);
	process.exit(2);
}

mkdirSync(path.join(dir, 'tls'), { recursive: true });
mkdirSync(path.join(dir, 'data'), { recursive: true });
if (values.fresh) rmSync(path.join(dir, 'data'), { recursive: true, force: true });
mkdirSync(path.join(dir, 'data'), { recursive: true });

function writeSecret(file: string, text: string): void {
	writeFileSync(file, text, { mode: 0o600 });
	chmodSync(file, 0o600);
}

// The ticket key: the portal signs with the private half; the arena trusts the public.
const keyFile = path.join(dir, 'ticket-ed25519.pem');
const pubFile = path.join(dir, 'ticket-ed25519.pub.hex');
if (!existsSync(keyFile) || !existsSync(pubFile)) {
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	writeSecret(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
	// the raw 32-byte key is the last 32 bytes of the SPKI DER encoding
	const der = publicKey.export({ format: 'der', type: 'spki' });
	writeFileSync(pubFile, der.subarray(der.length - 32).toString('hex'));
}
const publicHex = readFileSync(pubFile, 'utf8').trim();

// The portal's device hash key (the ticket's `dh`); arena never sees it.
const deviceFile = path.join(dir, 'device-hash.key');
if (!existsSync(deviceFile)) writeSecret(deviceFile, randomBytes(32).toString('hex'));

const resumeFile = path.join(dir, 'resume.key');
if (!existsSync(resumeFile)) writeSecret(resumeFile, randomBytes(32).toString('hex'));

// The REST API's bearer key: arena reads it from `api.key_file`, the portal from
// `ARENA_API_KEY_FILE`; neither prints it.
const apiKeyFile = path.join(dir, 'api.key');
if (!existsSync(apiKeyFile)) writeSecret(apiKeyFile, randomBytes(32).toString('hex'));

const cert = path.join(dir, 'tls/cert.pem');
const certKey = path.join(dir, 'tls/key.pem');
if (!existsSync(cert) || !existsSync(certKey)) {
	// P-256 key in PKCS#8, then a self-signed certificate for localhost (LibreSSL and OpenSSL alike)
	const sec1 = path.join(dir, 'tls/key.sec1.pem');
	const openssl = (args: string[]) => execFileSync('openssl', args, { stdio: 'ignore' });
	openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', sec1]);
	openssl(['pkcs8', '-topk8', '-nocrypt', '-in', sec1, '-out', certKey]);
	rmSync(sec1);
	chmodSync(certKey, 0o600);
	openssl([
		'req',
		'-new',
		'-x509',
		'-key',
		certKey,
		'-out',
		cert,
		'-days',
		'30',
		'-subj',
		'/CN=localhost',
		'-addext',
		'subjectAltName=DNS:localhost,IP:127.0.0.1'
	]);
}

const toml = (value: string) => JSON.stringify(value);
const config = `# Written by web/scripts/arena-dev.ts on every start: a development arena, not for production.
[listen]
ws_addr = "127.0.0.1:${wsPort}"
admin_addr = "127.0.0.1:${wsPort + 1}"

[tls]
cert_file = ${toml(cert)}
key_file = ${toml(certKey)}

[auth]
resume_key_file = ${toml(resumeFile)}
allowed_origins = [${origins.map(toml).join(', ')}]

[[auth.keys]]
kid = "${KID}"
public_key = "${publicHex}"

[limits]
max_sockets = 2048
handshake_concurrency = 256

[spectate]
max_guest_sockets = 256

[lobby]
# every local player connects from this one machine: the rated same-address rule (D-60) would
# never pair them; the ticket's device hash still keeps two accounts of one browser apart
same_network_rated = false

[pub]
max_http_conns = 256

[api]
key_file = ${toml(apiKeyFile)}

[store]
path = ${toml(path.join(dir, 'data/arena.db'))}

[log]
level = "info"
`;
const configFile = path.join(dir, 'arena.toml');
writeFileSync(configFile, config);

console.log(`arena dev server: wss://127.0.0.1:${wsPort} (admin http://127.0.0.1:${wsPort + 1})`);
console.log('portal env:');
console.log(
	`  PUBLIC_ARENA_URL=/__arena ARENA_DEV_PROXY=https://127.0.0.1:${wsPort} ` +
		`ARENA_TICKET_KID=${KID} ARENA_TICKET_KEY_FILE=${keyFile} DEVICE_HASH_KEY_FILE=${deviceFile}`
);
if (values.memory) console.log('  (--memory: no store, so no REST API and no sync)');
else {
	console.log(
		`  ARENA_API_URL=http://127.0.0.1:${wsPort + 1} ARENA_API_KEY_FILE=${apiKeyFile} SYNC_ENABLED=true`
	);
}

const args = ['--config', configFile];
if (values.memory) args.push('--dev-memory-journal');
const child = spawn(ARENA_BINARY, args, { stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
