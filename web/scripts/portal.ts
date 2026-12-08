import { runPortal } from '../src/lib/server/auth/stepup/cli.ts';

// Server-side tasks: `bun run portal -- admin enrol <user_id>` and friends (see `runPortal`).
const io = {
	out: (line: string) => console.log(line),
	err: (line: string) => console.error(line)
};

process.exitCode = runPortal(process.argv.slice(2), io);
