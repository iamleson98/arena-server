import type { SeasonFormValues } from '#lib/schemas/admin-season.js';

// The season form as data: sections of fields, each with a kind. The page renders them in a loop;
// the labels and the plain-language explanation of a field are `adminseason.f.<name>` and
// `adminseason.f.<name>.hint`, the section's `adminseason.sec.<id>` and `.desc`.

export type FieldKind = 'text' | 'number' | 'bool' | 'select' | 'time' | 'datetime' | 'textarea';
type Name = keyof SeasonFormValues & string;

export interface FieldSpec {
	name: Name;
	kind: FieldKind;
	step?: number;
	/** Select values, in order. */
	options?: readonly string[];
	/** Shown only while the section's switch is on (the templates). */
	needsSwitch?: boolean;
}

export interface SectionSpec {
	id: string;
	fields: readonly FieldSpec[];
	/** The switch that turns the whole section on (a template that may be absent). */
	switch?: Name;
}

export const SECTIONS: readonly SectionSpec[] = [
	{
		id: 'general',
		fields: [
			{ name: 'name', kind: 'text' },
			{ name: 'perfs', kind: 'text' },
			{ name: 'teamId', kind: 'text' },
			{ name: 'registration', kind: 'select', options: ['open', 'approval', 'invite_only'] },
			{ name: 'rulesVersion', kind: 'select' },
			{ name: 'startsAt', kind: 'datetime' },
			{ name: 'endsAt', kind: 'datetime' }
		]
	},
	{
		id: 'scoring',
		fields: [
			{ name: 'pointsTable', kind: 'text' },
			{ name: 'participationPoints', kind: 'number', step: 1 },
			{ name: 'bestN', kind: 'number', step: 1 },
			{ name: 'fieldScaleK', kind: 'number', step: 1 },
			{ name: 'minField', kind: 'number', step: 1 },
			{ name: 'swissMultiplier', kind: 'number', step: 0.1 },
			{ name: 'arenaWeight', kind: 'number', step: 0.1 },
			{ name: 'weeklyCap', kind: 'number', step: 1 },
			{ name: 'minCountedTournaments', kind: 'number', step: 1 }
		]
	},
	{
		id: 'eligibility',
		fields: [
			{ name: 'minAccountAgeDays', kind: 'number', step: 1 },
			{ name: 'minRatedGames', kind: 'number', step: 1 },
			{ name: 'requireRulesAccepted', kind: 'bool' },
			{ name: 'finalMonthRequired', kind: 'bool' },
			{ name: 'finalMonthWindowDays', kind: 'number', step: 1 }
		]
	},
	{
		id: 'review',
		fields: [
			{ name: 'reviewHoldDays', kind: 'number', step: 1 },
			{ name: 'closingCapHours', kind: 'number', step: 0.5 },
			{ name: 'berserkable', kind: 'bool' },
			{ name: 'bands', kind: 'textarea' }
		]
	},
	{
		id: 'arena',
		switch: 'arenaEnabled',
		fields: [
			{ name: 'arenaName', kind: 'text', needsSwitch: true },
			{ name: 'arenaTime', kind: 'time', needsSwitch: true },
			{ name: 'arenaMinutes', kind: 'number', step: 5, needsSwitch: true },
			{ name: 'arenaClockMinutes', kind: 'number', step: 0.25, needsSwitch: true },
			{ name: 'arenaIncrement', kind: 'number', step: 1, needsSwitch: true },
			{ name: 'arenaRated', kind: 'bool', needsSwitch: true },
			{ name: 'arenaBerserkable', kind: 'bool', needsSwitch: true }
		]
	},
	{
		id: 'swiss',
		switch: 'swissEnabled',
		fields: [
			{ name: 'swissName', kind: 'text', needsSwitch: true },
			{
				name: 'swissWeekday',
				kind: 'select',
				options: ['0', '1', '2', '3', '4', '5', '6'],
				needsSwitch: true
			},
			{ name: 'swissTime', kind: 'time', needsSwitch: true },
			{ name: 'swissStartsAt', kind: 'datetime', needsSwitch: true },
			{ name: 'swissRounds', kind: 'number', step: 1, needsSwitch: true },
			{ name: 'swissInterval', kind: 'number', step: 1, needsSwitch: true },
			{ name: 'swissClockMinutes', kind: 'number', step: 0.25, needsSwitch: true },
			{ name: 'swissIncrement', kind: 'number', step: 1, needsSwitch: true },
			{ name: 'swissRated', kind: 'bool', needsSwitch: true }
		]
	}
];

/** The weekday boxes of the arena template, Sunday first (the numbering the stored config uses). */
export const WEEKDAY_FIELDS = [
	'arenaDay0',
	'arenaDay1',
	'arenaDay2',
	'arenaDay3',
	'arenaDay4',
	'arenaDay5',
	'arenaDay6'
] as const satisfies readonly Name[];

/** After the season is live only these may change (the server enforces it; this only disables the rest). */
export const ALWAYS_EDITABLE: readonly Name[] = ['name', 'registration'];

const OPENNESS: Record<string, number> = { open: 0, approval: 1, invite_only: 2 };

/** A registration mode a live season may still move to: never stricter than today's. */
export const registrationAllowed = (current: string, next: string): boolean =>
	(OPENNESS[next] ?? 0) <= (OPENNESS[current] ?? 0);
