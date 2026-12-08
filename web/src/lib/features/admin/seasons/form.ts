import type { SeasonFormValues } from '#lib/schemas/admin-season.js';

// The season form as data: sections of fields, each with a kind. The page renders them in a loop;
// the labels and the plain-language explanation of a field are `adminseason.f.<name>` and
// `adminseason.f.<name>.hint`, the section's `adminseason.sec.<id>` and `.desc`.

export type FieldKind = 'text' | 'number' | 'bool' | 'select' | 'datetime';
type Name = keyof SeasonFormValues & string;

export interface FieldSpec {
	name: Name;
	kind: FieldKind;
	step?: number;
	/** Select values, in order. */
	options?: readonly string[];
}

export interface SectionSpec {
	id: string;
	fields: readonly FieldSpec[];
}

export const SECTIONS: readonly SectionSpec[] = [
	{
		id: 'general',
		fields: [
			{ name: 'name', kind: 'text' },
			{ name: 'perfs', kind: 'text' },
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
			{ name: 'requireRulesAccepted', kind: 'bool' },
			{ name: 'finalMonthRequired', kind: 'bool' },
			{ name: 'finalMonthWindowDays', kind: 'number', step: 1 }
		]
	},
	{
		id: 'review',
		fields: [
			{ name: 'reviewHoldDays', kind: 'number', step: 1 },
			{ name: 'closingCapHours', kind: 'number', step: 0.5 }
		]
	}
];

/** After the season is live only these may change (the server enforces it; this only disables the rest). */
export const ALWAYS_EDITABLE: readonly Name[] = ['name', 'registration'];

const OPENNESS: Record<string, number> = { open: 0, approval: 1, invite_only: 2 };

/** A registration mode a live season may still move to: never stricter than today's. */
export const registrationAllowed = (current: string, next: string): boolean =>
	(OPENNESS[next] ?? 0) <= (OPENNESS[current] ?? 0);
