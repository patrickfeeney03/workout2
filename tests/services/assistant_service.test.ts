import { beforeEach, describe, expect, it } from 'vitest';
import {
	LookupError,
	getBlockOverview,
	getExerciseHistory,
	getSwapOptions,
	listExercises
} from '$lib/server/services/assistant';
import {
	getDb,
	seedBlockWeek,
	seedExercise,
	seedMovementPattern,
	seedTrainingBlock,
	seedUser,
	seedWorkout,
	seedWorkoutExercise,
	seedWorkoutSet
} from '../support/fixtures';

const TODAY = '2026-10-28';

beforeEach(async () => {
	await seedUser({ id: 1 });
	await seedUser({ id: 2 });
	await seedMovementPattern({ id: 1, name: 'Horizontal push' });
	await seedMovementPattern({ id: 2, name: 'Squat' });
	await seedExercise({ id: 1, name: 'Bench Press', primaryMuscle: 'Chest', movementPatternId: 1 });
	await seedExercise({ id: 2, name: 'Incline Bench Press', primaryMuscle: 'chest, Shoulders', movementPatternId: 1 });
	await seedExercise({ id: 3, name: 'Cable Fly', primaryMuscle: 'Chest' });
	await seedExercise({ id: 4, name: 'Back Squat', primaryMuscle: 'Quads', movementPatternId: 2 });
	await seedExercise({ id: 9, userId: 2, name: 'Secret Press', primaryMuscle: 'Chest', movementPatternId: 1 });

	await seedTrainingBlock({ id: 1, name: 'Old', startDate: '2026-08-01', endDate: '2026-08-31' });
	await seedTrainingBlock({ id: 2, name: 'Now', startDate: '2026-10-01', endDate: '2026-10-31' });
	await seedTrainingBlock({ id: 9, userId: 2, name: 'Not mine', startDate: '2026-10-02', endDate: '2026-10-31' });
	await seedBlockWeek({ id: 1, trainingBlockId: 1, weekNumber: 1 });
	await seedBlockWeek({ id: 2, trainingBlockId: 2, weekNumber: 1 });

	await seedWorkout({ id: 1, blockWeekId: 1, title: 'Push', performedOn: '2026-08-05', status: 'completed' });
	await seedWorkoutExercise({ id: 10, workoutId: 1, exerciseId: 3 });
	await seedWorkoutSet({ id: 100, workoutExerciseId: 10, setNumber: 1, actualReps: 12, actualWeight: 20 });

	await seedWorkout({ id: 2, blockWeekId: 2, title: 'Day A', performedOn: '2026-10-05', status: 'completed' });
	await seedWorkoutExercise({ id: 20, workoutId: 2, exerciseId: 1, sortOrder: 1 });
	await seedWorkoutSet({ id: 200, workoutExerciseId: 20, setNumber: 1, actualReps: 8, actualWeight: 80 });
	await seedWorkoutExercise({ id: 21, workoutId: 2, exerciseId: 2, sortOrder: 2 });
	await seedWorkoutExercise({ id: 22, workoutId: 2, exerciseId: 4, sortOrder: 3 });
});

describe('assistant service', () => {
	it('lists only the user\'s exercises, with when they were last done', async () => {
		const exercises = await listExercises(getDb(), 1);
		expect(exercises.map(({ name }) => name)).toEqual(['Back Squat', 'Bench Press', 'Cable Fly', 'Incline Bench Press']);
		expect(exercises[2]).toMatchObject({ timesPerformed: 1, lastPerformed: '2026-08-05' });
	});

	it('ranks swaps outside the block first and lists the rest of the block', async () => {
		const result = await getSwapOptions(getDb(), 1, TODAY, 'bench press');
		expect(result.exercise).toMatchObject({ name: 'Bench Press', usedInWorkouts: ['Day A'] });
		expect(
			result.similarExercises.map(({ name, samePattern, sameMuscle, alreadyInBlock }) => [name, samePattern, sameMuscle, alreadyInBlock])
		).toEqual([
			['Cable Fly', false, true, false],
			['Incline Bench Press', true, true, true]
		]);
		expect(result.block?.name).toBe('Now');
		expect(result.block?.otherExercises.map(({ name }) => name)).toEqual(['Back Squat', 'Incline Bench Press']);
	});

	it('defaults to the running block, then to the last one trained', async () => {
		const now = await getBlockOverview(getDb(), 1, TODAY);
		expect(now.block?.name).toBe('Now');
		expect(now.block?.workouts[0].exercises[0]).toMatchObject({ name: 'Bench Press', sets: [{ id: 200, set: '8 × 80 kg' }] });
		expect((await getBlockOverview(getDb(), 1, '2026-09-15')).block?.name).toBe('Old');
		expect((await getBlockOverview(getDb(), 1, TODAY, 1)).block?.name).toBe('Old');
	});

	it('refuses other users\' blocks and exercises', async () => {
		await expect(getBlockOverview(getDb(), 1, TODAY, 9)).rejects.toThrow(LookupError);
		await expect(getExerciseHistory(getDb(), 1, 'Secret Press', 10)).rejects.toThrow(LookupError);
		await expect(getExerciseHistory(getDb(), 1, '9', 10)).rejects.toThrow(LookupError);
	});

	it('returns history, and asks for an id when a name is ambiguous', async () => {
		const history = await getExerciseHistory(getDb(), 1, 'fly', 10);
		expect(history.sessions).toEqual([{ date: '2026-08-05', workout: 'Push', notes: null, sets: ['12 × 20 kg'] }]);
		await expect(getExerciseHistory(getDb(), 1, 'press', 10)).rejects.toThrow(/id 1.*id 2/);
	});

	it('works without any training block', async () => {
		await seedUser({ id: 3 });
		await seedExercise({ id: 30, userId: 3, name: 'Row' });
		expect((await getSwapOptions(getDb(), 3, TODAY, 'Row')).block).toBeNull();
		expect((await getBlockOverview(getDb(), 3, TODAY)).block).toBeNull();
	});
});
