import { describe, expect, it } from 'vitest';
import {
	getPastWorkoutSetsForExercise,
	getWorkoutExerciseNames,
	saveWorkoutExercise
} from '$lib/server/services/workouts';
import type { WorkoutSetUpdate } from '$lib/server/services/workouts';
import {
	getDb,
	queryAll,
	queryOne,
	run,
	seedExercise,
	seedUser,
	seedWorkout,
	seedWorkoutExercise,
	seedWorkoutSet
} from '../support/fixtures';

function setUpdate(
	id: number,
	actualReps: number | null,
	actualWeight: number | null,
	extra: Partial<WorkoutSetUpdate> = {}
): WorkoutSetUpdate {
	return { id, actualReps, actualWeight, setType: 'working', notes: null, ...extra };
}

/** A set that already has a plan, so posted values are logged as actuals. */
function seedPlannedSet(seed: Parameters<typeof seedWorkoutSet>[0]): Promise<number> {
	return seedWorkoutSet({ targetReps: 8, targetWeight: 80, ...seed });
}

async function setValues(): Promise<Record<string, unknown>[]> {
	return queryAll(
		'SELECT id, target_reps, target_weight, actual_reps, actual_weight FROM workout_sets ORDER BY id'
	);
}

async function workoutStatus(workoutId: number): Promise<string | null> {
	const row = await queryOne<{ status: string }>('SELECT status FROM workouts WHERE id = ?', [
		workoutId
	]);
	return row?.status ?? null;
}

describe('saveWorkoutExercise', () => {
	it('saves every posted set plus rest and notes in one batch', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1 });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });
		await seedPlannedSet({ id: 101, workoutExerciseId: 10, setNumber: 2 });
		await seedPlannedSet({ id: 102, workoutExerciseId: 10, setNumber: 3 });

		const result = await saveWorkoutExercise(
			db,
			1,
			10,
			[
				setUpdate(100, 5, 60, { setType: 'warmup', notes: 'easy' }),
				setUpdate(101, 8, 80),
				setUpdate(102, 8, 82.5, { notes: 'failed last rep' })
			],
			{ targetRest: '2 mins', notes: 'keep elbows tucked' }
		);

		expect(result.saved).toBe(true);
		expect(result.status).toBe('completed');

		const sets = await queryAll<Record<string, unknown>>(
			'SELECT id, actual_reps, actual_weight, set_type, notes FROM workout_sets ORDER BY id'
		);
		expect(sets.map((row) => [row.id, row.actual_reps, row.actual_weight, row.set_type])).toEqual([
			[100, 5, 60, 'warmup'],
			[101, 8, 80, 'working'],
			[102, 8, 82.5, 'working']
		]);
		expect(sets[0].notes).toBe('easy');
		expect(sets[2].notes).toBe('failed last rep');

		const exercise = await queryOne<Record<string, unknown>>(
			'SELECT target_rest, notes FROM workout_exercises WHERE id = 10'
		);
		expect(exercise?.target_rest).toBe('2 mins');
		expect(exercise?.notes).toBe('keep elbows tucked');
	});

	it('only touches sets that belong to the posted workout exercise', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedExercise({ id: 6, userId: 1 });
		await seedWorkout({ id: 1, userId: 1 });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedWorkoutExercise({ id: 11, workoutId: 1, exerciseId: 6, sortOrder: 2 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });
		await seedPlannedSet({ id: 200, workoutExerciseId: 11, setNumber: 1 });

		// 200 belongs to exercise 11 even though it is owned by the same user; a form for exercise 10
		// must not be able to edit it.
		await saveWorkoutExercise(db, 1, 10, [setUpdate(100, 10, 100), setUpdate(200, 99, 999)]);

		const other = await queryOne<Record<string, unknown>>(
			'SELECT actual_reps, actual_weight FROM workout_sets WHERE id = 200'
		);
		expect(other?.actual_reps).toBeNull();
		expect(other?.actual_weight).toBeNull();
	});

	it('does not update soft-deleted sets', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1 });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1, isDeleted: 1 });

		await saveWorkoutExercise(db, 1, 10, [setUpdate(100, 10, 100)]);

		const deleted = await queryOne<Record<string, unknown>>(
			'SELECT actual_reps FROM workout_sets WHERE id = 100'
		);
		expect(deleted?.actual_reps).toBeNull();
	});

	it('returns false and writes nothing for another user’s workout exercise', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedUser({ id: 2 });
		await seedExercise({ id: 5, userId: 2 });
		await seedWorkout({ id: 1, userId: 2 });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });

		const result = await saveWorkoutExercise(db, 1, 10, [setUpdate(100, 10, 100)]);

		expect(result.saved).toBe(false);
		expect(result.status).toBeNull();
		const set = await queryOne<Record<string, unknown>>(
			'SELECT actual_reps FROM workout_sets WHERE id = 100'
		);
		expect(set?.actual_reps).toBeNull();
	});

	it('returns the newest set time after the save', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1 });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });
		await seedPlannedSet({ id: 101, workoutExerciseId: 10, setNumber: 2, isDeleted: 1 });
		// Setting modified_at explicitly skips the trigger, so these stamps stick.
		await run("UPDATE workout_sets SET modified_at = '2026-01-01 00:00:00' WHERE id = 100");
		await run("UPDATE workout_sets SET modified_at = '2099-01-01 00:00:00' WHERE id = 101");

		const result = await saveWorkoutExercise(db, 1, 10, [setUpdate(100, 8, 80)]);

		const set = await queryOne<{ modified_at: string }>(
			'SELECT modified_at FROM workout_sets WHERE id = 100'
		);
		expect(set?.modified_at).not.toBe('2026-01-01 00:00:00');
		// The deleted set's later stamp is ignored.
		expect(result.lastSetAt).toBe(set?.modified_at);
	});

	it('completes the workout when every active set has reps and weight', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1, status: 'planned' });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });
		await seedPlannedSet({ id: 101, workoutExerciseId: 10, setNumber: 2 });

		await saveWorkoutExercise(db, 1, 10, [setUpdate(100, 8, 80), setUpdate(101, 8, 82)]);

		expect(await workoutStatus(1)).toBe('completed');
	});

	it('leaves the workout planned while any active set is incomplete', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1, status: 'planned' });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });
		await seedPlannedSet({ id: 101, workoutExerciseId: 10, setNumber: 2 });

		const result = await saveWorkoutExercise(db, 1, 10, [setUpdate(100, 8, 80), setUpdate(101, 8, null)]);

		expect(result.status).toBe('planned');
		expect(await workoutStatus(1)).toBe('planned');
	});

	it('completes the workout when a set was missed but the last one is done', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1, status: 'planned' });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });
		await seedPlannedSet({ id: 101, workoutExerciseId: 10, setNumber: 2 });
		await seedPlannedSet({ id: 102, workoutExerciseId: 10, setNumber: 3 });

		const result = await saveWorkoutExercise(db, 1, 10, [
			setUpdate(100, 8, 80),
			setUpdate(101, null, null),
			setUpdate(102, 8, 80)
		]);

		expect(result.status).toBe('completed');
	});

	it('stays planned when the last exercise is done before the others', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedExercise({ id: 6, userId: 1 });
		await seedWorkout({ id: 1, userId: 1, status: 'planned' });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedWorkoutExercise({ id: 11, workoutId: 1, exerciseId: 6, sortOrder: 2 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });
		await seedPlannedSet({ id: 101, workoutExerciseId: 10, setNumber: 2 });
		await seedPlannedSet({ id: 200, workoutExerciseId: 11, setNumber: 1 });

		const last = await saveWorkoutExercise(db, 1, 11, [setUpdate(200, 8, 80)]);
		expect(last.status).toBe('planned');

		const first = await saveWorkoutExercise(db, 1, 10, [setUpdate(100, 8, 80)]);
		expect(first.status).toBe('completed');
	});

	it('stores the first values typed into an unplanned set as its plan', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1, status: 'planned' });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedWorkoutSet({ id: 100, workoutExerciseId: 10, setNumber: 1 });
		await seedWorkoutSet({ id: 101, workoutExerciseId: 10, setNumber: 2 });

		// Set 101 only gets reps typed so far.
		const result = await saveWorkoutExercise(db, 1, 10, [
			setUpdate(100, 10, 50),
			setUpdate(101, 12, null)
		]);

		expect(result.newPlans).toEqual([
			{ id: 100, reps: 10, weight: 50 },
			{ id: 101, reps: 12, weight: null }
		]);
		expect(await setValues()).toEqual([
			{ id: 100, target_reps: 10, target_weight: 50, actual_reps: null, actual_weight: null },
			{ id: 101, target_reps: 12, target_weight: null, actual_reps: null, actual_weight: null }
		]);
		// A plan is not a logged set, so the workout stays planned.
		expect(result.status).toBe('planned');

		// Once planned, the same field logs actuals; the still unplanned weight becomes a plan.
		const next = await saveWorkoutExercise(db, 1, 10, [
			setUpdate(100, 9, 52.5),
			setUpdate(101, 12, 40)
		]);

		expect(next.newPlans).toEqual([{ id: 101, reps: null, weight: 40 }]);
		expect(await setValues()).toEqual([
			{ id: 100, target_reps: 10, target_weight: 50, actual_reps: 9, actual_weight: 52.5 },
			{ id: 101, target_reps: 12, target_weight: 40, actual_reps: 12, actual_weight: null }
		]);
	});

	it('logs actuals for a set that has an actual but no plan', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1 });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedWorkoutSet({ id: 100, workoutExerciseId: 10, setNumber: 1, actualReps: 8, actualWeight: 60 });

		const result = await saveWorkoutExercise(db, 1, 10, [setUpdate(100, 9, 62.5)]);

		expect(result.newPlans).toEqual([]);
		expect(await setValues()).toEqual([
			{ id: 100, target_reps: null, target_weight: null, actual_reps: 9, actual_weight: 62.5 }
		]);
	});

	it('does not complete a workout that has no sets at all', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1, status: 'planned' });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });

		await saveWorkoutExercise(db, 1, 10, [], { targetRest: '90s' });

		expect(await workoutStatus(1)).toBe('planned');
	});

	it('ignores soft-deleted sets when deciding completion', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1, status: 'planned' });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1, isDeleted: 1 });
		await seedPlannedSet({ id: 101, workoutExerciseId: 10, setNumber: 2 });

		// The deleted set has no actuals, but it must not block completion of the active set.
		await saveWorkoutExercise(db, 1, 10, [setUpdate(101, 8, 80)]);

		expect(await workoutStatus(1)).toBe('completed');
	});

	it('rolls the whole batch back when one statement fails', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1 });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1, targetRest: 'old' });
		await seedPlannedSet({ id: 100, workoutExerciseId: 10, setNumber: 1, actualReps: 1, actualWeight: 1 });
		await seedPlannedSet({ id: 101, workoutExerciseId: 10, setNumber: 2, actualReps: 2, actualWeight: 2 });

		// Force the second set update to abort so the first update (and the rest change) must roll back.
		await db
			.prepare(
				`CREATE TRIGGER fail_second_set
				 BEFORE UPDATE ON workout_sets
				 WHEN OLD.id = 101
				 BEGIN SELECT RAISE(ABORT, 'boom'); END`
			)
			.run();

		await expect(
			saveWorkoutExercise(db, 1, 10, [setUpdate(100, 50, 50), setUpdate(101, 60, 60)], {
				targetRest: 'new'
			})
		).rejects.toThrow();

		const first = await queryOne<Record<string, unknown>>(
			'SELECT actual_reps, actual_weight FROM workout_sets WHERE id = 100'
		);
		expect(first?.actual_reps).toBe(1);
		expect(first?.actual_weight).toBe(1);

		const exercise = await queryOne<Record<string, unknown>>(
			'SELECT target_rest FROM workout_exercises WHERE id = 10'
		);
		expect(exercise?.target_rest).toBe('old');
	});
});

describe('getWorkoutExerciseNames', () => {
	it('groups names by workout in sort order and ignores other users and deleted rows', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedUser({ id: 2 });
		await seedExercise({ id: 5, userId: 1, name: 'Squat' });
		await seedExercise({ id: 6, userId: 1, name: 'Bench press' });
		await seedExercise({ id: 7, userId: 2, name: 'Someone else’s lift' });
		await seedWorkout({ id: 1, userId: 1 });
		await seedWorkout({ id: 2, userId: 1 });
		await seedWorkout({ id: 3, userId: 2 });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedWorkoutExercise({ id: 11, workoutId: 1, exerciseId: 6, sortOrder: 2 });
		await seedWorkoutExercise({ id: 12, workoutId: 1, exerciseId: 5, sortOrder: 3, isDeleted: 1 });
		await seedWorkoutExercise({ id: 13, workoutId: 2, exerciseId: 6, sortOrder: 1 });
		await seedWorkoutExercise({ id: 14, workoutId: 3, exerciseId: 7, sortOrder: 1 });

		const names = await getWorkoutExerciseNames(db, [1, 2, 3], 1);

		expect(names.get(1)).toEqual(['Squat', 'Bench press']);
		expect(names.get(2)).toEqual(['Bench press']);
		expect(names.has(3)).toBe(false);
	});

	it('returns an empty map for no workouts', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		expect((await getWorkoutExerciseNames(db, [], 1)).size).toBe(0);
	});
});

describe('getPastWorkoutSetsForExercise', () => {
	it('lists the latest workout first, by date rather than id', async () => {
		const db = getDb();
		await seedUser({ id: 1 });
		await seedExercise({ id: 5, userId: 1 });
		await seedWorkout({ id: 1, userId: 1, plannedOn: '2026-01-10' });
		await seedWorkout({ id: 2, userId: 1, plannedOn: '2026-01-20' });
		await seedWorkout({ id: 3, userId: 1, plannedOn: '2026-01-05' });
		await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 5, sortOrder: 1 });
		await seedWorkoutExercise({ id: 11, workoutId: 2, exerciseId: 5, sortOrder: 1 });
		await seedWorkoutExercise({ id: 12, workoutId: 3, exerciseId: 5, sortOrder: 1 });

		const history = await getPastWorkoutSetsForExercise(db, 5, 1);

		expect(history.map((entry) => entry.workout?.id)).toEqual([2, 1, 3]);
	});
});
