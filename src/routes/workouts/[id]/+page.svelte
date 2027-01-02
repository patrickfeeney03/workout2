<script lang="ts">
	import { applyAction, enhance } from '$app/forms';
	import { beforeNavigate, invalidateAll } from '$app/navigation';
	import type { SubmitFunction } from '@sveltejs/kit';
	import HoldToDelete from '$lib/components/HoldToDelete.svelte';
	import LocalTime from '$lib/components/LocalTime.svelte';
	import SaveState from '$lib/components/SaveState.svelte';
	import WeekPicker from '$lib/components/WeekPicker.svelte';
	import type { SaveState as SaveStateValue } from '$lib/types';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const workout = $derived(data.workout);
	const allSets = $derived(data.exercises.flatMap((item) => item.sets));
	/** Newest set time returned by each exercise form's last save, keyed by form name, so "Last set"
	 * updates without reloading the page data. */
	const lastSetAt = $state<Record<string, string>>({});
	const overallUpdated = $derived(
		latestStamp([...allSets.map((set) => set.modifiedAt), ...Object.values(lastSetAt)])
			?.slice(0, 16)
	);

	const durationSeconds = $derived(workout.durationSeconds);
	const durationHours = $derived(
		durationSeconds === null ? '' : String(Math.floor(durationSeconds / 3600))
	);
	const durationMinutes = $derived(
		durationSeconds === null ? '' : String(Math.floor((durationSeconds % 3600) / 60))
	);
	const durationSecs = $derived(durationSeconds === null ? '' : String(durationSeconds % 60));

	/** Last `modified_at` among the given SQLite timestamps, as `YYYY-MM-DD HH:MM:SS` (UTC). */
	function latestStamp(values: (string | null | undefined)[]): string | null {
		let latest: string | null = null;
		for (const value of values) {
			if (value && (latest === null || value > latest)) latest = value;
		}
		return latest ? latest.replace('T', ' ').slice(0, 19) : null;
	}

	/** Plans that saves stored since the page data loaded, keyed by set id. The server stores the
	 * first value typed into an unplanned set as its plan (see `saveWorkoutExercise`). */
	const savedPlans = $state<Record<number, { reps?: number; weight?: number }>>({});

	/** Show each new plan as its input's placeholder and clear the value that became the plan. */
	function showNewPlans(
		form: HTMLFormElement,
		plans: { id: number; reps: number | null; weight: number | null }[]
	) {
		for (const { id, reps, weight } of plans) {
			savedPlans[id] ??= {};
			if (reps !== null) {
				savedPlans[id].reps = reps;
				clearPlannedInput(form, `sets[${id}][actual_reps]`, reps);
			}
			if (weight !== null) {
				savedPlans[id].weight = weight;
				clearPlannedInput(form, `sets[${id}][actual_weight]`, weight);
			}
		}
	}

	/** Clear an input whose value became the plan; keep anything typed since the save was sent. */
	function clearPlannedInput(form: HTMLFormElement, name: string, plan: number) {
		const input = form.querySelector<HTMLInputElement>(`input[name="${name}"]`);
		if (input && input.value !== '' && Number(input.value) === plan) input.value = '';
	}

	/** Auto-save on change: submit the enclosing form, keep the values the user just typed. */
	function autoSave(event: Event) {
		const element = event.currentTarget as HTMLFormElement | null;
		element?.requestSubmit();
	}

	/** The form holding typed values that no save has picked up yet. */
	let unsavedForm: HTMLFormElement | null = null;
	let typingTimer: ReturnType<typeof setTimeout> | undefined;

	/** `change` only fires on leaving a field, so the last value typed also saves after a pause. */
	function saveAfterTyping(event: Event) {
		unsavedForm = event.currentTarget as HTMLFormElement;
		clearTimeout(typingTimer);
		// A first value becomes the set's plan, so a half-typed one must wait until the field is left.
		if ((event.target as HTMLElement).dataset.unplanned !== undefined) return;
		typingTimer = setTimeout(() => {
			// An unfinished number such as "12." would pop up a validation message mid-typing.
			if (unsavedForm?.checkValidity()) saveTyped();
		}, 1000);
	}

	function saveTyped() {
		clearTimeout(typingTimer);
		const form = unsavedForm;
		unsavedForm = null;
		form?.requestSubmit();
	}

	// Going back or locking the phone does not reliably fire `change` either.
	beforeNavigate(saveTyped);

	// -------------------------------------------------------------------------
	// Per-form save state.
	//
	// Every form saves independently and shows its own saving/saved/error state. Saves are
	// serialized per form: while one request is in flight another change is remembered and
	// resubmitted as soon as the first response lands. The resubmission starts *before* any data reload
	// re-renders the server data, so it captures the newest values the user typed — a slow earlier
	// response can never overwrite a newer edit.
	// -------------------------------------------------------------------------

	const saveStates = $state<Record<string, SaveStateValue>>({});
	const inFlight = new Map<string, boolean>();
	const queued = new Map<string, { form: HTMLFormElement; submitter: HTMLElement | null }>();
	const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

	/** Overwritten by the status a save returns, so set saves do not need a full page reload. */
	let workoutStatus = $derived<string>(workout.status ?? 'planned');

	function setSaveState(name: string, state: SaveStateValue) {
		const timer = idleTimers.get(name);
		if (timer) clearTimeout(timer);
		saveStates[name] = state;
		if (state === 'saved') {
			idleTimers.set(
				name,
				setTimeout(() => {
					if (saveStates[name] === 'saved') saveStates[name] = 'idle';
				}, 2500)
			);
		}
	}

	/**
	 * `use:enhance` handler for one form. `invalidateAll: false` keeps single-field auto-saves from
	 * re-running the whole D1-backed page load (the server stores exactly what was posted, so the
	 * page data would not change anyway). Form values are never reset, so a failed save never loses
	 * what the user typed.
	 */
	function enhanceForm(name: string, options: { invalidateAll?: boolean } = {}): SubmitFunction {
		return ({ formElement, submitter, cancel }) => {
			if (inFlight.get(name)) {
				queued.set(name, { form: formElement, submitter });
				cancel();
				return;
			}

			inFlight.set(name, true);
			setSaveState(name, 'saving');

			// Buttons with their own `formaction` (move / add / delete a set or exercise) change what
			// the page shows, so those always reload the data.
			const reloadData =
				submitter?.hasAttribute('formaction') || (options.invalidateAll ?? true);

			return async ({ result }) => {
				inFlight.delete(name);

				if (result.type === 'success') {
					// The server returns the (possibly auto-completed) status and the new last set time so
					// the page can reflect them without re-running the whole load.
					const saved = result.data as
						| { status?: unknown; lastSetAt?: unknown; newPlans?: unknown }
						| undefined;
					if (typeof saved?.status === 'string') workoutStatus = saved.status;
					if (typeof saved?.lastSetAt === 'string') lastSetAt[name] = saved.lastSetAt;
					// Before the queued save below reads the form, so it does not post the plan as done.
					if (Array.isArray(saved?.newPlans)) showNewPlans(formElement, saved.newPlans);
					const next = queued.get(name);
					queued.delete(name);
					if (next && !next.form.isConnected) {
						// The user left the page, and browsers ignore submits from a removed form.
						await fetch(next.form.action, {
							method: 'POST',
							headers: { accept: 'application/json' },
							body: new FormData(next.form)
						});
						return;
					}
					if (next) {
						try {
							// Captures the newest values before a data reload can re-render them over.
							next.form.requestSubmit(next.submitter ?? undefined);
						} catch {
							// The queued button is no longer in the form; the typed values are still there,
							// so a manual save or the next change submits them.
						}
					}
					// Not `update()`: its `applyAction` moves focus to <body> on every success, which
					// blurs the input the user has moved on to and is typing in, and that blur fires
					// another `change` (another save, another blur...). This page never reads the
					// `form` prop, so a success only needs fresh data when the action changed the page.
					if (reloadData) await invalidateAll();
					if (!next) setSaveState(name, 'saved');
					return;
				}

				queued.delete(name);
				if (result.type === 'redirect') {
					await applyAction(result);
					return;
				}
				// Not applied: an `error` result would replace the page, and the typed values, with the
				// error page. Leaving a field or the page tries again.
				setSaveState(name, 'error');
				unsavedForm ??= formElement;
			};
		};
	}

	function confirmSubmit(message: string) {
		return (event: Event) => {
			if (!confirm(message)) event.preventDefault();
		};
	}
</script>

<svelte:head>
	<title>{workout.title ?? 'Workout'} · Gym Tracker</title>
</svelte:head>

<svelte:document
	onvisibilitychange={() => {
		if (document.visibilityState === 'hidden') saveTyped();
	}}
/>

<main class="page">
	<div class="crumbs">
		<a href="/workouts">Workouts</a>
		<span class="faint">/</span>
		<span class="truncate">{workout.title ?? 'Workout'}</span>
	</div>

	<section class="card">
		<div class="head-grid">
			<form
				method="POST"
				action="?/update_title"
				use:enhance={enhanceForm('title')}
				onchange={autoSave}
				class="field span-2"
			>
				<label for="title">Title</label>
				<div class="row tight">
					<input id="title" name="title" value={workout.title ?? ''} autocomplete="off" class="grow" />
					<button class="btn btn-sm btn-ghost" type="submit">Save</button>
					<SaveState state={saveStates.title ?? 'idle'} />
				</div>
			</form>

			<form method="POST" action="?/update_planned_on" use:enhance={enhanceForm('planned_on', { invalidateAll: false })} onchange={autoSave} class="field">
				<label for="planned_on">Planned date</label>
				<div class="row tight">
					<input
						id="planned_on"
						name="planned_on"
						type="date"
						value={workout.plannedOn ?? ''}
						class="grow"
						onclick={(event) => (event.currentTarget as HTMLInputElement).showPicker?.()}
					/>
					<button class="btn btn-sm btn-ghost" type="submit">Save</button>
					<SaveState state={saveStates.planned_on ?? 'idle'} />
				</div>
			</form>

			<form method="POST" action="?/update_status" use:enhance={enhanceForm('status', { invalidateAll: false })} onchange={autoSave} class="field">
				<label for="status">Status</label>
				<div class="row tight">
					<select id="status" name="status" class="grow" value={workoutStatus}>
						<option value="planned">Planned</option>
						<option value="completed">Completed</option>
						<option value="skipped">Skipped</option>
					</select>
					<button class="btn btn-sm btn-ghost" type="submit">Save</button>
					<SaveState state={saveStates.status ?? 'idle'} />
				</div>
			</form>

			<form method="POST" action="?/update_duration" use:enhance={enhanceForm('duration', { invalidateAll: false })} onchange={autoSave} class="field">
				<label for="duration_hours">Duration</label>
				<div class="row tight">
					<input
						id="duration_hours"
						name="duration_hours"
						type="number"
						min="0"
						class="small-input num"
						placeholder="0"
						value={durationHours}
					/>
					<span class="faint small">h</span>
					<input
						name="duration_minutes"
						type="number"
						min="0"
						max="59"
						class="small-input num"
						placeholder="0"
						value={durationMinutes}
						aria-label="Duration minutes"
					/>
					<span class="faint small">m</span>
					<input
						name="duration_secs"
						type="number"
						min="0"
						max="59"
						class="small-input num"
						placeholder="0"
						value={durationSecs}
						aria-label="Duration seconds"
					/>
					<span class="faint small">s</span>
					<button class="btn btn-sm btn-ghost" type="submit">Save</button>
					<SaveState state={saveStates.duration ?? 'idle'} />
				</div>
			</form>

			<form method="POST" action="?/update_body_weight" use:enhance={enhanceForm('body_weight', { invalidateAll: false })} onchange={autoSave} class="field">
				<label for="body_weight">Body weight</label>
				<div class="row tight">
					<input
						id="body_weight"
						name="body_weight"
						type="number"
						step="any"
						class="medium-input num"
						value={workout.bodyWeight ?? ''}
					/>
					<span class="faint small">kg</span>
					<button class="btn btn-sm btn-ghost" type="submit">Save</button>
					<SaveState state={saveStates.body_weight ?? 'idle'} />
				</div>
			</form>

			<form method="POST" action="?/update_week" use:enhance={enhanceForm('week')} onchange={autoSave} class="field span-2">
				<label for="block_week_id">Week</label>
				<div class="row tight">
					<div class="grow">
						<WeekPicker
							id="block_week_id"
							label="Week"
							name="block_week_id"
							blocks={data.trainingBlocks}
							weeksByBlock={data.weeksByBlock}
							value={workout.blockWeekId}
							noneLabel="-- None --"
						/>
					</div>
					<button class="btn btn-sm btn-ghost" type="submit">Save</button>
					{#if workout.blockWeekId && data.week?.trainingBlockId}
						<a class="small" href={`/blocks/${data.week.trainingBlockId}/weeks/${workout.blockWeekId}`}>View</a>
					{/if}
					<SaveState state={saveStates.week ?? 'idle'} />
				</div>
			</form>

			<form method="POST" action="?/create_week" use:enhance class="field span-2">
				<label for="new_week_block_id">New week</label>
				<div class="row tight">
					<select id="new_week_block_id" name="training_block_id" class="grow">
						{#each data.trainingBlocks as block (block.id)}
							<option value={block.id} selected={block.id === data.currentBlockId}>{block.name}</option>
						{/each}
					</select>
					<select name="week_number" class="grow" aria-label="Week number">
						{#each data.weekNumbers as weekNumber (weekNumber)}
							<option value={weekNumber} selected={weekNumber === data.nextWeekNumber}>
								Week {weekNumber}
							</option>
						{/each}
					</select>
					<select name="week_type" class="grow" aria-label="Week type">
						{#each data.weekTypes as weekType (weekType)}
							<option value={weekType}>{weekType}</option>
						{/each}
					</select>
					<button class="btn btn-sm" type="submit">Create</button>
				</div>
			</form>

			<div class="row span-2 meta">
				{#if workout.routineId}
					<a class="small" href={`/routines/${workout.routineId}`}>Template routine</a>
				{/if}
				{#if overallUpdated}
					<span class="faint small">Last updated: {overallUpdated} UTC</span>
				{/if}
			</div>
		</div>

		<div class="row actions">
			<form method="POST" action="?/duplicate" use:enhance>
				<button class="btn btn-sm" type="submit">Duplicate workout</button>
			</form>
			<form method="POST" action="?/delete_workout" use:enhance>
				<HoldToDelete label="Delete workout" />
			</form>
		</div>
	</section>

	<p class="alert small session-note">
		⏱️ <strong>Note:</strong> Start this session in Google Health (Fitbit) on your watch or phone before
		the first set.
	</p>

	<div class="stack">
		{#each data.exercises as item (item.association.id)}
			{@const wex = item.association}
			{@const exercise = item.exercise}
			{@const updated = latestStamp([
				...item.sets.map((set) => set.modifiedAt),
				lastSetAt[`exercise-${wex.id}`]
			])}
			<!-- Tab only walks each set's reps, weight and notes; every other control in the card has
			     tabindex="-1" and is click / tap only.
			     The action has its full path because going back changes the URL before the last save. -->
			<form
				method="POST"
				action={`/workouts/${workout.id}?/update_workout_sets`}
				use:enhance={enhanceForm(`exercise-${wex.id}`, { invalidateAll: false })}
				oninput={saveAfterTyping}
				onchange={saveTyped}
				class="card exercise"
			>
				<input type="hidden" name="workout_exercise_id" value={wex.id} />
				<input type="hidden" name="workout_id" value={workout.id} />

				<div class="exercise-head">
					<div class="move-col">
						<button
							type="submit"
							formaction="?/move_exercise"
							name="direction"
							value="up"
							tabindex="-1"
							class="icon-btn move-btn"
							title="Move exercise up"
							aria-label="Move exercise up">▲</button
						>
						<button
							type="submit"
							formaction="?/move_exercise"
							name="direction"
							value="down"
							tabindex="-1"
							class="icon-btn move-btn"
							title="Move exercise down"
							aria-label="Move exercise down">▼</button
						>
					</div>

					<div class="exercise-title">
						{#if exercise}
							<a href={`/exercises/${exercise.id}`} tabindex="-1"><h3>{exercise.name}</h3></a>
						{:else}
							<h3>Unknown exercise</h3>
						{/if}
						{#if exercise?.equipment}
							<div class="faint small">⚙️ {exercise.equipment}</div>
						{/if}
						{#if exercise?.notes}
							<div class="muted small italic">{exercise.notes}</div>
						{/if}
						{#if updated}
							<div class="faint small num">Last set: <LocalTime timestamp={updated} seconds /></div>
						{/if}
					</div>

					<button
						type="submit"
						formaction="?/delete_exercise"
						tabindex="-1"
						class="btn btn-danger btn-sm"
						onclick={confirmSubmit('Remove this exercise from the workout?')}>Remove</button
					>
				</div>

				<div class="row tight target-rest">
					<label for={`rest-${wex.id}`}>Target rest</label>
					<input
						id={`rest-${wex.id}`}
						name="target_rest"
						value={wex.targetRest ?? ''}
						placeholder="x mins"
						tabindex="-1"
						class="small-input wide"
					/>
				</div>

				<div class="field">
					<label for={`wex-notes-${wex.id}`}>Notes / warm-up</label>
					<textarea
						id={`wex-notes-${wex.id}`}
						class="exercise-notes"
						name="workout_exercise_notes"
						tabindex="-1"
						rows="1"
						placeholder="e.g. any special warm-up routine for this exercise">{wex.notes ?? ''}</textarea
					>
				</div>

				<div class="set-rows">
					{#each item.sets as set (set.id)}
						{@const plannedReps = savedPlans[set.id]?.reps ?? set.targetReps}
						{@const plannedWeight = savedPlans[set.id]?.weight ?? set.targetWeight}
						<div class="set-row">
							<div class="move-col">
								<button
									type="submit"
									formaction="?/move_set_up"
									name="set_id"
									value={set.id}
									tabindex="-1"
									class="icon-btn move-btn"
									title="Move set up"
									aria-label="Move set up">▲</button
								>
								<button
									type="submit"
									formaction="?/move_set_down"
									name="set_id"
									value={set.id}
									tabindex="-1"
									class="icon-btn move-btn"
									title="Move set down"
									aria-label="Move set down">▼</button
								>
							</div>

							<div class="set-fields">
								<div class="row set-main">
									<span class="set-num num">{set.setNumber}.</span>
									<input
										class="small-input num"
										type="number"
										step="any"
										inputmode="decimal"
										name={`sets[${set.id}][actual_reps]`}
										value={set.actualReps === null ? '' : String(set.actualReps)}
										placeholder={plannedReps === null ? ' ' : String(plannedReps)}
										title={`Target reps: ${plannedReps ?? '—'}`}
										aria-label="Actual reps"
										data-unplanned={(plannedReps === null && set.actualReps === null) || undefined}
									/>
									<div class="field-inline">
										<input
											class="medium-input num"
											type="number"
											step="any"
											inputmode="decimal"
											name={`sets[${set.id}][actual_weight]`}
											value={set.actualWeight === null ? '' : String(set.actualWeight)}
											placeholder={plannedWeight === null ? ' ' : String(plannedWeight)}
											title={`Target weight: ${plannedWeight ?? '—'} kg`}
											aria-label="Actual weight"
											data-unplanned={(plannedWeight === null && set.actualWeight === null) ||
												undefined}
										/>
										<span class="faint small">kg</span>
									</div>
									<select
										class="type-select"
										tabindex="-1"
										name={`sets[${set.id}][set_type]`}
										value={set.setType}
										aria-label="Set type"
									>
										<option value="working">working</option>
										<option value="warmup">warmup</option>
									</select>
									<button
										type="submit"
										formaction="?/delete_set"
										name="set_id"
										value={set.id}
										tabindex="-1"
										class="icon-btn delete-btn"
										title="Delete set"
										aria-label="Delete set"
										onclick={confirmSubmit(`Delete set ${set.setNumber}?`)}>×</button
									>
								</div>
								<textarea
									class="set-notes"
									name={`sets[${set.id}][notes]`}
									rows="1"
									placeholder="Add note...">{set.notes ?? ''}</textarea
								>
							</div>
						</div>
					{/each}
					{#if item.sets.length === 0}
						<p class="muted small">No sets yet. Add a warm-up or working set below.</p>
					{/if}
				</div>

				<div class="row">
					<button type="submit" formaction="?/add_blank_set_start" tabindex="-1" class="btn btn-sm">
						+ Warm-up set (top)
					</button>
					<button type="submit" formaction="?/add_blank_set" tabindex="-1" class="btn btn-sm"
						>+ Add set</button
					>
					<button type="submit" tabindex="-1" class="btn btn-sm btn-primary">Save sets</button>
					<SaveState state={saveStates[`exercise-${wex.id}`] ?? 'idle'} />
				</div>
			</form>
		{/each}
	</div>

	<details class="card add-exercise">
		<summary>Add exercise to workout</summary>
		<form method="POST" action="?/add_exercise" use:enhance class="stack-sm inner">
			<div class="field">
				<label for="exercise_id">Existing exercises</label>
				<select id="exercise_id" name="exercise_id">
					<option value="">-- Choose an exercise --</option>
					{#each Object.entries(data.exerciseGroups) as [pattern, list] (pattern)}
						<optgroup label={pattern}>
							{#each list as exercise (exercise.id)}
								<option value={exercise.id}>
									{exercise.name}{exercise.primaryMuscle ? ` - ${exercise.primaryMuscle}` : ''}
								</option>
							{/each}
						</optgroup>
					{/each}
				</select>
			</div>
			<div class="field">
				<label for="new_exercise_name">Or quick-add a new exercise</label>
				<input id="new_exercise_name" name="new_exercise_name" placeholder="e.g. 100m Sprints" />
				<small class="faint">Anything quick-added is created in the exercises database.</small>
			</div>
			<button class="btn btn-primary btn-sm" type="submit">Add to workout</button>
		</form>
	</details>
</main>

<style>
	.crumbs {
		display: flex;
		gap: 0.4rem;
		align-items: center;
		margin-bottom: 0.5rem;
		font-size: 0.9rem;
	}

	.truncate {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.head-grid {
		display: grid;
		grid-template-columns: 1fr;
		gap: 0.6rem;
	}

	/* Grid items default to min-width:auto, which lets long inputs / week labels
	   force the column (and the page) wider than the viewport on phones. */
	.head-grid > * {
		min-width: 0;
	}

	.span-2 {
		grid-column: 1 / -1;
	}

	@media (min-width: 40rem) {
		.head-grid {
			grid-template-columns: 1fr 1fr;
		}
	}

	.tight {
		gap: 0.35rem;
		margin: 0;
	}

	.tight input,
	.tight select {
		margin: 0;
	}

	.grow {
		flex: 1 1 8rem;
		width: auto;
		min-width: 0;
	}

	.meta {
		gap: 0.75rem;
	}

	.actions {
		margin-top: 0.75rem;
		gap: 0.5rem;
	}

	.actions form {
		margin: 0;
	}

	.session-note {
		margin: 0.75rem 0;
	}

	.exercise {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
	}

	.exercise-head {
		display: flex;
		align-items: flex-start;
		gap: 0.5rem;
	}

	.exercise-head h3 {
		margin: 0;
		font-size: 1.05rem;
	}

	.exercise-title {
		flex: 1;
		min-width: 0;
	}

	.italic {
		font-style: italic;
	}

	.move-col {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		flex: 0 0 auto;
	}

	.move-btn {
		min-width: 2.75rem;
		min-height: 2.75rem;
		padding: 0.2rem;
		font-size: 0.7rem;
		color: var(--text-muted);
	}

	.target-rest {
		display: flex;
		align-items: center;
		gap: 0.4rem;
	}

	.target-rest label {
		margin: 0;
		white-space: nowrap;
	}

	.wide {
		width: 9ch;
	}

	.set-rows {
		display: flex;
		flex-direction: column;
		border: 1px solid var(--border);
		border-radius: calc(var(--radius) - 2px);
	}

	.set-row {
		display: flex;
		gap: 0.4rem;
		padding: 0.4rem;
		border-bottom: 1px solid var(--border);
	}

	.set-row:last-child {
		border-bottom: none;
	}

	.set-fields {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		flex: 1;
		min-width: 0;
	}

	.set-main {
		align-items: center;
		flex-wrap: wrap;
		gap: 0.2rem;
	}

	.set-num {
		min-width: 1rem;
		color: var(--text-muted);
		font-size: 0.8rem;
	}

	.set-main .field-inline {
		gap: 0.25rem;
	}

	/* Target values show as faint placeholders; logged values turn green so filled sets stand out.
	   Empty targets use a ' ' placeholder because :placeholder-shown never matches an empty one. */
	.set-main input::placeholder {
		color: var(--text-faint);
		opacity: 1;
	}

	/* No plan yet: the server saves what is typed here as the plan, so it is not a logged value. */
	.set-main input:not(:placeholder-shown):not([data-unplanned]) {
		color: var(--accent);
		border-color: color-mix(in oklab, var(--accent) 60%, var(--border-strong));
		background: color-mix(in oklab, var(--accent) 14%, var(--bg-inset));
	}

	/* Mobile-first: keep reps / weight compact so the set type stays on the same row. */
	.set-main .small-input,
	.set-main .medium-input {
		width: 5ch;
		min-width: 3.5ch;
	}

	.type-select {
		width: auto;
		min-width: 4.5rem;
		min-height: 2.5rem;
		padding: 0.25rem;
		font-size: 0.8rem;
	}

	/* Match the numeric inputs, which grow to 2.75rem on touch devices. */
	@media (pointer: coarse) {
		.type-select {
			min-height: 2.75rem;
		}
	}

	@media (min-width: 40rem) {
		.set-main {
			gap: 0.35rem;
		}

		.set-main .small-input {
			width: 5.5ch;
		}

		.set-main .medium-input {
			width: 8ch;
		}

		.type-select {
			min-width: 6.5rem;
		}
	}

	.delete-btn {
		color: var(--text-faint);
		border-color: transparent;
		background: transparent;
		font-size: 1.25rem;
		line-height: 1;
		min-width: 2rem;
	}

	@media (hover: hover) and (pointer: fine) {
		.delete-btn:hover {
			color: var(--danger);
			border-color: transparent;
		}
	}

	/* Grow with the text instead of scrolling inside one line. */
	.exercise-notes {
		resize: vertical;
		field-sizing: content;
	}

	.set-notes {
		min-height: 2.25rem;
		padding: 0.35rem 0.5rem;
		/* 16px: anything smaller makes iOS Safari zoom the page when the field is tapped. */
		font-size: 1rem;
		resize: vertical;
		field-sizing: content;
	}

	.add-exercise {
		margin-top: 0.75rem;
	}

	.add-exercise summary {
		cursor: pointer;
		font-weight: 600;
		min-height: 2.75rem;
		display: flex;
		align-items: center;
	}

	.add-exercise .inner {
		margin-top: 0.6rem;
	}
</style>
