import { runPortal } from '../src/lib/server/auth/stepup/cli.ts';
import { runOrganizer, type TokenSource } from '../src/lib/server/organizer/token-admin.ts';

// Server-side tasks: `bun run portal -- admin enrol <lichess_id>` (see `runPortal`) and
// `bun run portal -- organizer set-token < token-file` (see `runOrganizer`).
const io = {
	out: (line: string) => console.log(line),
	err: (line: string) => console.error(line)
};

const INPUT_LIMIT = 1024;

async function readStdin(): Promise<string> {
	let text = '';
	for await (const chunk of process.stdin) {
		text += chunk.toString('utf8');
		if (text.length > INPUT_LIMIT) throw new Error('stdin is too long for a token');
	}
	return text;
}

/** One line from the terminal with the echo off; Ctrl-C leaves without a trace. */
function promptHidden(): Promise<string> {
	const { stdin } = process;
	process.stderr.write('Lichess API token (input hidden): ');
	stdin.setRawMode(true);
	stdin.resume();
	stdin.setEncoding('utf8');
	return new Promise((resolve) => {
		let typed = '';
		const finish = (): void => {
			stdin.setRawMode(false);
			stdin.pause();
			stdin.removeListener('data', onData);
			process.stderr.write('\n');
			resolve(typed);
		};
		const onData = (chunk: string): void => {
			for (const character of chunk) {
				if (character === '\u0003') {
					stdin.setRawMode(false);
					process.stderr.write('\n');
					process.exit(130);
				}
				if (character === '\r' || character === '\n' || character === '\u0004')
					return finish();
				typed = character === '\u007f' ? typed.slice(0, -1) : typed + character;
			}
		};
		stdin.on('data', onData);
	});
}

const source: TokenSource = {
	isTty: process.stdin.isTTY === true,
	read: readStdin,
	prompt: promptHidden
};

const args = process.argv.slice(2);
const area = args[0] === '--' ? args[1] : args[0];
process.exitCode =
	area === 'organizer' ? await runOrganizer(args, io, source) : runPortal(args, io);
