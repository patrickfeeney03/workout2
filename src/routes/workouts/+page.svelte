<script lang="ts">
	import { onMount } from 'svelte';
	import { enhance } from '$app/forms';
	import { preloadData } from '$app/navigation';
	import WeekPicker from '$lib/components/WeekPicker.svelte';
	import { splitWorkoutWeeks, type WeekGroup } from '$lib/workoutWeeks';
	import type { PageData, Snapshot } from './$types';

	let { data }: { data: PageData } = $props();

	// SvelteKit keeps one preloaded navigation at a time, and a phone has no hover: warm the first
	// workout of the current week while the list is idle so tapping it renders without a data round trip.
	// Other links are preloaded by the router on touchstart, just before the tap.
	onMount(() => {
		const first = document.querySelector<HTMLAnchorElement>('.current-week a[href^="/workouts/"]');
		if (first) void preloadData(first.href).catch(() => {});
	});

	function ucfirst(value: string | null): string {
		return value ? value.charAt(0).toUpperCase() + value.slice(1) : '';
	}

	function statusClass(status: string | null): string {
		if (status === 'completed') return 'chip chip-accent';
		if (status === 'skipped') return 'chip chip-danger';
		return 'chip';
	}

	type Item = PageData['items'][number];

	function weekLabel(item: Item): string {
		if (!item.week) return 'No week';
		return `${item.block?.name ?? 'Unknown Block'} · Week ${item.week.weekNumber ?? ''} (${item.week.weekType || 'Standard'})`;
	}

	const weeks = $derived(
		splitWorkoutWeeks(data.items, data.today, ({ workout, week }) => ({
			weekId: week?.id ?? null,
			date: (workout.plannedOn || workout.performedOn || workout.createdAt || '').slice(0, 10)
		}))
	);

	const CURRENT_TITLES = { this: 'Current week', latest: 'Latest week', next: 'Next week' };

	function countWorkouts(groups: WeekGroup<Item>[]): number {
		return groups.reduce((total, group) => total + group.items.length, 0);
	}

	// Only upcoming weeks start closed. Both are left as they were when coming back from a workout.
	let upcomingOpen = $state(false);
	let earlierOpen = $state(true);
	export const snapshot: Snapshot<{ upcoming: boolean; earlier: boolean }> = {
		capture: () => ({ upcoming: upcomingOpen, earlier: earlierOpen }),
		restore: (open) => {
			upcomingOpen = open.upcoming;
			earlierOpen = open.earlier;
		}
	};
</script>

<svelte:head>
	<title>Workouts · Gym Tracker</title>
</svelte:head>

{#snippet weekList(groups: WeekGroup<Item>[])}
	<div class="stack week-groups">
		{#each groups as group (group.items[0].workout.id)}
			<section class="week-group" aria-label={weekLabel(group.items[0])}>
				<div class="week-label faint small">{weekLabel(group.items[0])}</div>
				<div class="stack week-cards">
					{#each group.items as item (item.workout.id)}
						<article class="card">
							<div class="row-between">
								<div class="row">
									<strong>
										<a href={`/workouts/${item.workout.id}`}>{item.workout.title}</a>
									</strong>
									<span class={statusClass(item.workout.status)}>
										{ucfirst(item.workout.status)}
									</span>
								</div>
								<span class="faint small">{item.plannedLabel}</span>
							</div>

							{#if item.routine || item.week}
								<div class="meta stack-sm">
									{#if item.routine}
										<div>
											<strong>Routine:</strong>
											{item.routine.name}
											{#if item.routine.splitName || item.routine.splitDay}
												— <em>{item.routine.splitName ?? ''} (Day {item.routine.splitDay ?? ''})</em>
											{/if}
										</div>
									{/if}
									{#if item.week}
										<div>
											<strong>Block:</strong>
											{item.block?.name ?? 'Unknown Block'}
											— Week {item.week.weekNumber ?? ''}
											({item.week.weekType || 'Standard'})
										</div>
									{/if}
								</div>
							{/if}

							{#if item.performedLabel || item.durationMinutes}
								<div class="meta muted">
									{#if item.performedLabel}
										Performed: {item.performedLabel}
									{/if}
									{#if item.performedLabel && item.durationMinutes}
										•
									{/if}
									{#if item.durationMinutes}
										{item.durationMinutes} mins
									{/if}
								</div>
							{/if}
						</article>
					{/each}
				</div>
			</section>
		{/each}
	</div>
{/snippet}

<main class="page">
	<div class="row-between">
		<h1>Workouts</h1>
		<span class="chip">{data.items.length} total</span>
	</div>

	<details class="card">
		<summary><strong>Log a New Workout</strong></summary>
		<form method="POST" action="?/handle_workout" use:enhance class="stack-sm log-form">
			<div class="grid">
				<div class="field">
					<label for="block_week_id">Week</label>
					<WeekPicker
						id="block_week_id"
						label="Week"
						name="block_week_id"
						placeholder="-- Choose a week --"
						noneLabel="No Week"
						noneValue={0}
						required
						blocks={data.trainingBlocks}
						weeksByBlock={data.weeksByBlock}
					/>
				</div>
				<div class="field">
					<label for="routine_id">Routine</label>
					<select id="routine_id" name="routine_id" required>
						<option value="" selected disabled>-- Choose a routine --</option>
						<option value="0">No Routine</option>
						{#each data.routines as routine (routine.id)}
							<option value={routine.id}>{routine.name}</option>
						{/each}
					</select>
				</div>
			</div>

			<div class="grid">
				<div class="field">
					<label for="title">Title</label>
					<input id="title" name="title" placeholder="Workout title" required />
				</div>
				<div class="field">
					<label for="planned_on">Date</label>
					<input
						id="planned_on"
						name="planned_on"
						type="date"
						required
						value={data.today}
						onclick={(event) => (event.currentTarget as HTMLInputElement).showPicker?.()}
					/>
				</div>
			</div>

			<button class="btn-primary" type="submit">Create Workout</button>
		</form>
	</details>

	{#if data.items.length === 0}
		<p class="card muted">No workouts logged yet.</p>
	{:else}
		{#if weeks.upcoming.length > 0}
			<details class="other-weeks" bind:open={upcomingOpen}>
				<summary>Upcoming <span class="chip">{countWorkouts(weeks.upcoming)}</span></summary>
				{@render weekList(weeks.upcoming)}
			</details>
		{/if}

		<section class="current-week">
			<h3>{CURRENT_TITLES[weeks.currentIs]}</h3>
			{@render weekList(weeks.current)}
		</section>

		{#if weeks.earlier.length > 0}
			<details class="other-weeks" bind:open={earlierOpen}>
				<summary>Earlier <span class="chip">{countWorkouts(weeks.earlier)}</span></summary>
				{@render weekList(weeks.earlier)}
			</details>
		{/if}
	{/if}
</main>

<style>
	details summary {
		cursor: pointer;
		font-size: 1.1rem;
	}

	.other-weeks {
		margin: 1rem 0;
	}

	.other-weeks summary {
		padding: 0.5rem 0;
		font-weight: 600;
	}

	.other-weeks[open] summary {
		margin-bottom: 0.5rem;
	}

	.log-form {
		padding: 0.5rem 0 0;
	}

	.meta {
		margin-top: 0.5rem;
		font-size: 0.9rem;
	}

	.meta strong {
		font-weight: 600;
	}

	.week-groups {
		gap: 1.25rem;
	}

	/* A light "[" down the left of each week's workouts. */
	.week-group {
		position: relative;
		padding-left: 0.75rem;
	}

	.week-group::before {
		content: '';
		position: absolute;
		inset: 0 auto 0 0;
		width: 0.4rem;
		border: 2px solid var(--border-strong);
		border-right: none;
		border-radius: 6px 0 0 6px;
	}

	/* Tighter than the gap between weeks, so each week reads as one group. */
	.week-cards {
		gap: 0.5rem;
	}

	.week-cards > .card + .card {
		margin-top: 0;
	}

	.week-label {
		margin-bottom: 0.35rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
