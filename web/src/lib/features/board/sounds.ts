// Board sounds, synthesised with the Web Audio API (our own, no sample files): short, quiet and
// optional. The choice is kept in localStorage; nothing plays until the user has interacted with
// the page (the browser's autoplay rule) or when muted.

export type SoundKind = 'move' | 'capture' | 'check' | 'notify';

const KEY = 'arena.sound';

type Tone = { freq: number; at: number; dur: number; gain: number; type: OscillatorType };

const TONES: Record<SoundKind, Tone[]> = {
	move: [{ freq: 420, at: 0, dur: 0.05, gain: 0.18, type: 'triangle' }],
	capture: [
		{ freq: 300, at: 0, dur: 0.06, gain: 0.22, type: 'triangle' },
		{ freq: 190, at: 0.03, dur: 0.07, gain: 0.16, type: 'triangle' }
	],
	check: [
		{ freq: 660, at: 0, dur: 0.08, gain: 0.14, type: 'sine' },
		{ freq: 880, at: 0.07, dur: 0.1, gain: 0.12, type: 'sine' }
	],
	notify: [
		{ freq: 523, at: 0, dur: 0.12, gain: 0.12, type: 'sine' },
		{ freq: 784, at: 0.12, dur: 0.18, gain: 0.12, type: 'sine' }
	]
};

let context: AudioContext | null = null;

export function soundEnabled(): boolean {
	try {
		return localStorage.getItem(KEY) !== 'off';
	} catch {
		return false;
	}
}

export function setSoundEnabled(on: boolean): void {
	try {
		localStorage.setItem(KEY, on ? 'on' : 'off');
	} catch {
		// storage unavailable (private mode): the choice lasts for this page only
	}
}

export function playSound(kind: SoundKind): void {
	if (typeof AudioContext === 'undefined' || !soundEnabled()) return;
	try {
		context ??= new AudioContext();
		if (context.state === 'suspended') void context.resume();
		const start = context.currentTime;
		for (const tone of TONES[kind]) {
			const osc = context.createOscillator();
			const gain = context.createGain();
			osc.type = tone.type;
			osc.frequency.value = tone.freq;
			const t0 = start + tone.at;
			gain.gain.setValueAtTime(0.0001, t0);
			gain.gain.exponentialRampToValueAtTime(tone.gain, t0 + 0.005);
			gain.gain.exponentialRampToValueAtTime(0.0001, t0 + tone.dur);
			osc.connect(gain).connect(context.destination);
			osc.start(t0);
			osc.stop(t0 + tone.dur + 0.02);
		}
	} catch {
		// audio is a nicety: a failure is silent
	}
}
