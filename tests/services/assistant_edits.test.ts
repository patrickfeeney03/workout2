import { beforeEach, describe, expect, it } from 'vitest';
import { LookupError } from '$lib/server/services/assistant';
import {
	addEntry,
	createExercise,
	createWorkout,
	editEntry,
	removeEntry,
	swapExercise,
	updateExercise,
	updateWorkout
} from '$lib/server/services/assistantEdits';
import {
	getDb,
	queryAll,
	queryOne,
	seedBlockWeek,
	seedExercise,
	seedMovementPattern,
	seedRoutine,
	seedRoutineExercise,
	seedRoutineSet,
	seedTrainingBlock,
	seedUser,
	seedWorkout,
	seedWorkoutExercise,
	seedWorkoutSet
} from '../support/fixtures';

const TODAY = '2026-10-28';

/** Bench (1) is done in workout 1, planned in 2, half logged in 3; workout 4 already has Dips (2). */
beforeEach(async () => {
	await seedUser({ id: 1 });
	await seedUser({ id: 2 });
	await seedMovementPattern({ id: 1, name: 'Push' });
	await seedExercise({ id: 1, name: 'Bench', equipment: 'Barbell' });
	await seedExercise({ id: 2, name: 'Dips' });
	await seedExercise({ id: 9, userId: 2, name: 'Theirs' });
	await seedTrainingBlock({ id: 1, name: 'Now', startDate: '2026-10-01', endDate: '2026-10-31' });
	await seedBlockWeek({ id: 1, trainingBlockId: 1, weekNumber: 1 });
	await seedTrainingBlock({ id: 9, userId: 2, name: 'Theirs' });
	await seedBlockWeek({ id: 9, trainingBlockId: 9, weekNumber: 1 });

	for (const id of [1, 2, 3, 4]) {
		await seedWorkout({ id, blockWeekId: 1, title: `W${id}`, plannedOn: `2026-10-2${id}`, status: id === 1 ? 'completed' : 'planned' });
		await seedWorkoutExercise({ id: id * 10, workoutId: id, exerciseId: 1, sortOrder: 1 });
		const logged = id === 1 || id === 3;
		await seedWorkoutSet({ id: id * 100, workoutExerciseId: id * 10, setNumber: 1, targetReps: 8, targetWeight: 80, ...(logged ? { actualReps: 8, actualWeight: 80 } : {}) });
	}
	await seedWorkoutExercise({ id: 41, workoutId: 4, exerciseId: 2, sortOrder: 2 });
	await seedWorkout({ id: 9, userId: 2, title: 'Theirs', plannedOn: '2026-10-22' });
	await seedWorkoutExercise({ id: 90, workoutId: 9, exerciseId: 9 });
	await seedWorkoutSet({ id: 900, workoutExerciseId: 90, setNumber: 1, targetReps: 5 });

	await seedRoutine({ id: 1, name: 'Push day' });
	await seedRoutineExercise({ id: 10, routineId: 1, exerciseId: 1, sortOrder: 1 });
	await seedRoutineSet({ id: 100, routineExerciseId: 10, setNumber: 1, targetReps: 8, targetWeight: 80 });
	await seedRoutine({ id: 9, userId: 2, name: 'Theirs' });
});

const exerciseOf = async (entry: number) =>
	(await queryOne<{ exercise_id: number }>('SELECT exercise_id FROM workout_exercises WHERE id = ?', [entry]))?.exercise_id;

describe('swapExercise', () => {
	it('changes only planned, unlogged workouts of the current block', async () => {
		const result = await swapExercise(getDb(), 1, TODAY, { from: 'bench', to: 'dips', keepWeights: false });
		expect(result.changed.map(({ id }) => id)).toEqual([2]);
		expect(result.skipped.map(({ id }) => id)).toEqual([3, 4]);
		expect(await Promise.all([10, 20, 30, 40].map(exerciseOf))).toEqual([1, 2, 1, 1]);
		expect(await queryAll('SELECT target_reps, target_weight FROM workout_sets WHERE id IN (100, 200) ORDER BY id')).toEqual([
			{ target_reps: 8, target_weight: 80 },
			{ target_reps: 8, target_weight: null }
		]);
	});

	it('refuses completed workouts even when named, and can target a routine alone', async () => {
		const named = await swapExercise(getDb(), 1, TODAY, { from: 'bench', to: 'dips', workoutIds: [1], keepWeights: true });
		expect(named).toMatchObject({ changed: [], skipped: [{ id: 1 }] });

		const routine = await swapExercise(getDb(), 1, TODAY, { from: 'bench', to: 'dips', routineIds: [1], keepWeights: true });
		expect(routine.changed).toEqual([{ kind: 'routine', id: 1, title: 'Push day' }]);
		expect(await exerciseOf(20)).toBe(1);
		expect(await queryOne('SELECT target_weight FROM routine_sets WHERE id = 100')).toEqual({ target_weight: 80 });
	});
});

describe('entries and sets', () => {
	it('adds an exercise with sets to a workout and to a routine', async () => {
		const workout = await addEntry(getDb(), 1, 'workout', 2, 'dips', [{ target_reps: 10 }, { target_reps: 8, target_weight: 5 }]);
		expect(workout.exercises.map(({ name }) => name)).toEqual(['Bench', 'Dips']);
		expect(workout.exercises[1].sets.map(({ set }) => set)).toEqual(['not logged (target 10 reps)', 'not logged (target 8 × 5 kg)']);
		const routine = await addEntry(getDb(), 1, 'routine', 1, 'dips', [{ target_reps: 10 }]);
		expect(routine.exercises[1]).toMatchObject({ name: 'Dips', sets: [{ set: 'not logged (target 10 reps)' }] });
	});

	it('updates only the given fields, adds and removes sets', async () => {
		await editEntry(getDb(), 1, 'workout', 20, { sets: [{ set_id: 200, target_weight: 85 }, { target_reps: 6 }], targetRest: '3 min' });
		expect(await queryAll('SELECT set_number, target_reps, target_weight FROM workout_sets WHERE workout_exercise_id = 20 ORDER BY set_number')).toEqual([
			{ set_number: 1, target_reps: 8, target_weight: 85 },
			{ set_number: 2, target_reps: 6, target_weight: null }
		]);
		const after = await editEntry(getDb(), 1, 'workout', 20, { removeSetIds: [200] });
		expect(after.exercises[0]).toMatchObject({ rest: '3 min', sets: [{ set: 'not logged (target 6 reps)' }] });
	});

	it('completes the workout when its last set is logged, as the app does', async () => {
		const workout = await editEntry(getDb(), 1, 'workout', 20, { sets: [{ set_id: 200, actual_reps: 8, actual_weight: 80 }] });
		expect(workout).toMatchObject({ status: 'completed' });
	});

	it('rejects a foreign set id without changing anything, and logged values on routines', async () => {
		await expect(editEntry(getDb(), 1, 'workout', 20, { notes: 'x', sets: [{ set_id: 900, target_reps: 1 }] })).rejects.toThrow(LookupError);
		expect(await queryOne('SELECT notes FROM workout_exercises WHERE id = 20')).toEqual({ notes: null });
		await expect(editEntry(getDb(), 1, 'routine', 10, { sets: [{ set_id: 100, actual_reps: 1 }] })).rejects.toThrow(/plan/);
	});
});

describe('workouts and exercises', () => {
	it('creates a workout from a routine and updates it', async () => {
		const workout = await createWorkout(getDb(), 1, { title: 'Next', plannedOn: '2026-10-30', routineId: 1, blockWeekId: 1 });
		expect(workout).toMatchObject({ title: 'Next', week: 1, status: 'planned', exercises: [{ name: 'Bench' }] });
		const updated = await updateWorkout(getDb(), 1, workout.id, { planned_on: '2026-10-31', notes: 'easy' });
		expect(updated).toMatchObject({ title: 'Next', date: '2026-10-31', notes: 'easy' });
	});

	it('creates and updates exercises, keeping untouched fields', async () => {
		expect(await createExercise(getDb(), 1, { name: 'Machine Press', movement_pattern: 'push' })).toMatchObject({ movementPattern: 'Push' });
		await expect(createExercise(getDb(), 1, { name: 'BENCH' })).rejects.toThrow(/already exists/);
		await expect(createExercise(getDb(), 1, { name: 'X', movement_pattern: 'nope' })).rejects.toThrow(/Choose from: Push/);
		expect(await updateExercise(getDb(), 1, 'Bench', { primary_muscle: 'Chest' })).toMatchObject({ name: 'Bench', equipment: 'Barbell', primaryMuscle: 'Chest' });
	});
});

it('never touches another user\'s data', async () => {
	const db = getDb();
	const snapshot = async () => [
		await queryAll('SELECT * FROM workouts WHERE user_id = 2'),
		await queryAll('SELECT * FROM workout_exercises WHERE workout_id = 9'),
		await queryAll('SELECT * FROM workout_sets WHERE workout_exercise_id = 90'),
		await queryAll('SELECT * FROM exercises WHERE user_id = 2'),
		await queryAll('SELECT * FROM routine_exercises WHERE routine_id = 9')
	];
	const before = await snapshot();
	const attempts = [
		() => addEntry(db, 1, 'workout', 9, 'bench', []),
		() => addEntry(db, 1, 'routine', 9, 'bench', []),
		() => addEntry(db, 1, 'workout', 2, 'Theirs', []),
		() => editEntry(db, 1, 'workout', 90, { notes: 'x' }),
		() => removeEntry(db, 1, 'workout', 90),
		() => updateWorkout(db, 1, 9, { title: 'x' }),
		() => updateExercise(db, 1, '9', { name: 'x' }),
		() => swapExercise(db, 1, TODAY, { from: 'bench', to: 'Theirs', keepWeights: true }),
		() => createWorkout(db, 1, { title: 'x', plannedOn: TODAY, routineId: 9 }),
		() => createWorkout(db, 1, { title: 'x', plannedOn: TODAY, blockWeekId: 9 })
	];
	for (const attempt of attempts) await expect(attempt()).rejects.toThrow(LookupError);
	expect(await snapshot()).toEqual(before);
});
