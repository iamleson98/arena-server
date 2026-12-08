import { acceptTeamRequestsJob, resumeOrganizerIntentsJob } from '../../organizer/requests.ts';
import { sponsorStatsFlushJob } from '../../sponsors/jobs.ts';
import { STANDINGS_JOBS } from '../../standings/jobs.ts';
import type { JobDefinition } from '../types.ts';
import { ratingHistoryJob } from './ratingHistory.ts';
import { teamMembersJob } from './teamMembers.ts';
import { tournamentFinalizeJob } from './tournamentFinalize.ts';
import { tournamentGamesJob } from './tournamentGames.ts';
import { tournamentLiveJob } from './tournamentLive.ts';
import { tournamentsDiscoverJob } from './tournamentsDiscover.ts';
import { userProfilesJob, userProfilesTopJob } from './userProfiles.ts';

export const SYNC_JOBS: readonly JobDefinition[] = [
	teamMembersJob,
	tournamentsDiscoverJob,
	tournamentLiveJob,
	tournamentFinalizeJob,
	tournamentGamesJob,
	userProfilesJob,
	userProfilesTopJob,
	ratingHistoryJob
];

/** Every job the scheduler runs: the sync jobs, the standings jobs and the organizer jobs. */
export const REGISTERED_JOBS: readonly JobDefinition[] = [
	...SYNC_JOBS,
	...STANDINGS_JOBS,
	acceptTeamRequestsJob,
	resumeOrganizerIntentsJob,
	sponsorStatsFlushJob
];
