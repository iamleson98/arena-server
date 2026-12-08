<script lang="ts">
	import { SuiSkeleton } from '#lib/sui/skeleton/index.js';
</script>

<div class="grid gap-4" aria-hidden="true" data-testid="admin-skeleton">
	<SuiSkeleton class="h-9 w-56" />
	<SuiSkeleton class="h-4 w-80 max-w-full" />
	<div class="grid gap-4 md:grid-cols-3">
		<SuiSkeleton class="h-28 w-full rounded-(--radius-card)" />
		<SuiSkeleton class="h-28 w-full rounded-(--radius-card)" />
		<SuiSkeleton class="h-28 w-full rounded-(--radius-card)" />
	</div>
	<SuiSkeleton class="h-64 w-full rounded-(--radius-card)" />
</div>
