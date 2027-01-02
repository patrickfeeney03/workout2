/**
 * Read models for the MCP tools (`$lib/server/mcp/tools`): compact, name-based views of the log that
 * an AI can reason about. Read-only, and every statement is scoped to `userId`.
 */

import { bind, selectAll, type Db } from '$lib/server/db';
import { optFloat, optStr, reqInt, reqStr, type Row, type TrainingBlock } from '$lib/types';
import { getBlockWeeksForBlockDesc, getTrainingBlocks } from './blocks';
import { WORKOUT_DATE, groupBy, oneLine, setLine } from './export';

/** A request that names something the user does not have. The message is shown to the AI. */
export class LookupError extends Error {}

export interface ExerciseSummary {
	readonly id: number;
	readonly name: string;
	readonly equipment: string | null;
	readonly primaryMuscle: string | null;
	readonly movementPattern: string | null;
	readonly description: string | null;
	readonly notes: string | null;
	readonly timesPerformed: number;
	readonly lastPerformed: string | null;
}

export async function listExercises(db: Db, userId: number): Promise<ExerciseSummary[]> {
	const rows = await selectAll<Row>(
		db,
		`SELECT e.id, e.name, e.equipment, e.primary_muscle, e.description, e.notes,
			mp.name AS movement_pattern,
			COUNT(DISTINCT w.id) AS times_performed, MAX(${WORKOUT_DATE}) AS last_performed
		FROM exercises e
		LEFT JOIN movement_patterns mp ON mp.id = e.movement_pattern_id
		LEFT JOIN workout_exercises we ON we.exercise_id = e.id AND we.is_deleted = 0
		LEFT JOIN workouts w ON w.id = we.workout_id AND w.user_id = e.user_id
			AND w.is_deleted = 0 AND w.status = 'completed'
		WHERE e.user_id = ?
		GROUP BY e.id
		ORDER BY e.name`,
		[userId]
	);
	return rows.map((row) => {
		const timesPerformed = reqInt(row.times_performed);
		return {
			id: reqInt(row.id),
			name: reqStr(row.name).trim(),
			equipment: text(row.equipment),
			primaryMuscle: text(row.primary_muscle),
			movementPattern: text(row.movement_pattern),
			description: oneLine(row.description),
			notes: oneLine(row.notes),
			timesPerformed,
			// With no completed workout the date expression has nothing to read.
			lastPerformed: timesPerformed > 0 ? text(row.last_performed) : null
		};
	});
}

/** Finds an exercise by id, exact name, or an unambiguous part of its name. */
export function resolveExercise(exercises: ExerciseSummary[], query: string): ExerciseSummary {
	const wanted = query.trim().toLowerCase();
	const named = exercises.filter((exercise) => exercise.name.toLowerCase() === wanted);
	const byId = /^\d+$/.test(wanted) ? exercises.filter(({ id }) => id === Number(wanted)) : [];
	const partial = wanted
		? exercises.filter((exercise) => exercise.name.toLowerCase().includes(wanted))
		: [];
	const matches = [byId, named, partial].find((candidates) => candidates.length > 0) ?? [];

	if (matches.length === 1) return matches[0];
	if (matches.length === 0) {
		throw new LookupError(`No exercise matches "${query}". Call list_exercises to see them all.`);
	}
	const options = matches.slice(0, 20).map(({ id, name }) => `${name} (id ${id})`);
	throw new LookupError(`Several exercises match "${query}": ${options.join(', ')}. Use the id.`);
}

export async function getExerciseHistory(db: Db, userId: number, query: string, limit: number) {
	const exercise = resolveExercise(await listExercises(db, userId), query);
	const rows = await selectAll<Row>(
		db,
		`SELECT we.id, we.notes, w.title, ${WORKOUT_DATE} AS workout_date
		FROM workout_exercises we
		INNER JOIN workouts w ON w.id = we.workout_id
		WHERE we.exercise_id = ? AND we.is_deleted = 0
			AND w.user_id = ? AND w.is_deleted = 0 AND w.status = 'completed'
		ORDER BY workout_date DESC, w.id DESC, we.id DESC
		LIMIT ?`,
		[exercise.id, userId, limit]
	);
	// `limit` is at most 50, so the id list stays below D1's parameter cap.
	const ids = rows.map((row) => reqInt(row.id));
	const sets = ids.length
		? await selectAll<Row>(
				db,
				`SELECT * FROM workout_sets
				WHERE is_deleted = 0 AND workout_exercise_id IN (${ids.map(() => '?').join(', ')})
				ORDER BY workout_exercise_id, set_number, id`,
				ids
			)
		: [];
	const setsById = groupBy(sets, (row) => reqInt(row.workout_exercise_id));

	return {
		exercise,
		sessions: rows.map((row) => ({
			date: text(row.workout_date),
			workout: text(row.title),
			notes: oneLine(row.notes),
			sets: (setsById.get(reqInt(row.id)) ?? []).map(setLine)
		}))
	};
}

/**
 * The requested block, or the current one: the block whose dates include today, else the one
 * trained most recently, else the first listed. Null only when the user has no blocks.
 */
export async function findBlock(
	db: Db,
	userId: number,
	today: string,
	blocks: TrainingBlock[],
	blockId?: number
): Promise<TrainingBlock | null> {
	if (blockId !== undefined) {
		const block = blocks.find(({ id }) => id === blockId);
		if (!block) throw new LookupError(`There is no training block with id ${blockId}.`);
		return block;
	}

	const running = blocks
		.filter(({ startDate, endDate }) => startDate && startDate <= today && (!endDate || endDate >= today))
		.sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? ''));
	if (running.length > 0) return running[0];

	const [latest] = await selectAll<Row>(
		db,
		`SELECT bw.training_block_id AS id
		FROM workouts w
		INNER JOIN block_weeks bw ON bw.id = w.block_week_id AND bw.is_deleted = 0
		INNER JOIN training_blocks tb ON tb.id = bw.training_block_id AND tb.user_id = w.user_id
		WHERE w.user_id = ? AND w.is_deleted = 0 AND ${WORKOUT_DATE} <= ?
		ORDER BY ${WORKOUT_DATE} DESC, w.id DESC
		LIMIT 1`,
		[userId, today]
	);
	return blocks.find(({ id }) => id === (latest ? reqInt(latest.id) : null)) ?? blocks[0] ?? null;
}

/**
 * The user's workouts matching `filter` (SQL over `w` and `bw`) with exercises and sets, in training
 * order. Every id an edit needs is included: `entryId` is one exercise within one workout.
 */
async function loadWorkouts(db: Db, userId: number, filter: string, values: unknown[]) {
	const from = `FROM workouts w
		LEFT JOIN block_weeks bw ON bw.id = w.block_week_id AND bw.is_deleted = 0`;
	const where = `WHERE w.user_id = ? AND w.is_deleted = 0 AND ${filter}`;
	const params = [userId, ...values];

	const [workouts, exercises, sets] = await db.batch<Row>([
		bind(
			db,
			`SELECT w.id, w.title, w.status, w.notes, w.routine_id, ${WORKOUT_DATE} AS workout_date,
				bw.week_number, bw.week_type, r.name AS routine_name
			${from}
			LEFT JOIN routines r ON r.id = w.routine_id AND r.user_id = w.user_id
			${where}
			ORDER BY bw.training_block_id, bw.week_number, workout_date, w.id`,
			params
		),
		bind(
			db,
			`SELECT we.id, we.workout_id, we.exercise_id, we.notes, we.target_rest, e.name
			${from}
			INNER JOIN workout_exercises we ON we.workout_id = w.id AND we.is_deleted = 0
			INNER JOIN exercises e ON e.id = we.exercise_id
			${where}
			ORDER BY we.workout_id, we.sort_order, we.id`,
			params
		),
		bind(
			db,
			`SELECT ws.*
			${from}
			INNER JOIN workout_exercises we ON we.workout_id = w.id AND we.is_deleted = 0
			INNER JOIN workout_sets ws ON ws.workout_exercise_id = we.id AND ws.is_deleted = 0
			${where}
			ORDER BY ws.workout_exercise_id, ws.set_number, ws.id`,
			params
		)
	]);

	const setsById = groupBy(sets.results ?? [], (row) => reqInt(row.workout_exercise_id));
	const exercisesByWorkout = groupBy(exercises.results ?? [], (row) => reqInt(row.workout_id));

	return (workouts.results ?? []).map((row) => ({
		id: reqInt(row.id),
		week: optFloat(row.week_number),
		weekType: text(row.week_type),
		date: text(row.workout_date),
		title: text(row.title),
		routineId: optFloat(row.routine_id),
		routine: text(row.routine_name),
		status: text(row.status),
		notes: oneLine(row.notes),
		exercises: (exercisesByWorkout.get(reqInt(row.id)) ?? []).map((entry) =>
			entrySummary(entry, setsById.get(reqInt(entry.id)) ?? [])
		)
	}));
}

/** One exercise within a workout or routine. */
function entrySummary(entry: Row, sets: Row[]) {
	return {
		entryId: reqInt(entry.id),
		exerciseId: reqInt(entry.exercise_id),
		name: reqStr(entry.name).trim(),
		rest: text(entry.target_rest),
		notes: oneLine(entry.notes),
		sets: sets.map((set) => ({ id: reqInt(set.id), set: setLine(set) }))
	};
}

export async function getWorkoutById(db: Db, userId: number, workoutId: number) {
	const [workout] = await loadWorkouts(db, userId, 'w.id = ?', [workoutId]);
	if (!workout) throw new LookupError(`There is no workout with id ${workoutId}.`);
	return workout;
}

/** Workouts between two dates, whether or not they belong to a block. */
export async function getWorkoutsBetween(db: Db, userId: number, start: string, end: string) {
	return {
		start,
		end,
		workouts: await loadWorkouts(db, userId, `${WORKOUT_DATE} BETWEEN ? AND ?`, [start, end])
	};
}

/** Routines (reusable templates) with their exercises and planned sets. */
async function loadRoutines(db: Db, userId: number, filter = '1 = 1', values: unknown[] = []) {
	const where = `WHERE r.user_id = ? AND r.is_deleted = 0 AND ${filter}`;
	const params = [userId, ...values];
	const [routines, exercises, sets] = await db.batch<Row>([
		bind(db, `SELECT r.id, r.name, r.description, r.notes FROM routines r ${where} ORDER BY r.name`, params),
		bind(
			db,
			`SELECT re.id, re.routine_id, re.exercise_id, re.notes, re.target_rest, e.name
			FROM routines r
			INNER JOIN routine_exercises re ON re.routine_id = r.id AND re.is_deleted = 0
			INNER JOIN exercises e ON e.id = re.exercise_id
			${where}
			ORDER BY re.routine_id, re.sort_order, re.id`,
			params
		),
		bind(
			db,
			`SELECT rs.*
			FROM routines r
			INNER JOIN routine_exercises re ON re.routine_id = r.id AND re.is_deleted = 0
			INNER JOIN routine_sets rs ON rs.routine_exercise_id = re.id AND rs.is_deleted = 0
			${where}
			ORDER BY rs.routine_exercise_id, rs.set_number, rs.id`,
			params
		)
	]);
	const setsById = groupBy(sets.results ?? [], (row) => reqInt(row.routine_exercise_id));
	const exercisesByRoutine = groupBy(exercises.results ?? [], (row) => reqInt(row.routine_id));
	return (routines.results ?? []).map((row) => ({
		id: reqInt(row.id),
		name: reqStr(row.name).trim(),
		description: oneLine(row.description),
		notes: oneLine(row.notes),
		exercises: (exercisesByRoutine.get(reqInt(row.id)) ?? []).map((entry) =>
			entrySummary(entry, setsById.get(reqInt(entry.id)) ?? [])
		)
	}));
}

export function listRoutines(db: Db, userId: number) {
	return loadRoutines(db, userId);
}

export async function getRoutineDetail(db: Db, userId: number, routineId: number) {
	const [routine] = await loadRoutines(db, userId, 'r.id = ?', [routineId]);
	if (!routine) throw new LookupError(`There is no routine with id ${routineId}.`);
	return routine;
}

function loadBlockWorkouts(db: Db, userId: number, blockId: number) {
	return loadWorkouts(db, userId, 'bw.training_block_id = ?', [blockId]);
}

function blockSummary(block: TrainingBlock) {
	return {
		id: block.id,
		name: block.name,
		startDate: text(block.startDate),
		endDate: text(block.endDate),
		notes: oneLine(block.notes)
	};
}

export async function getBlockOverview(db: Db, userId: number, today: string, blockId?: number) {
	const blocks = await getTrainingBlocks(db, userId);
	const block = await findBlock(db, userId, today, blocks, blockId);
	const weeks = block ? await getBlockWeeksForBlockDesc(db, block.id, userId) : [];
	return {
		today,
		block: block && {
			...blockSummary(block),
			weeks: weeks
				.toReversed()
				.map(({ id, weekNumber, weekType }) => ({ id, number: weekNumber, type: weekType })),
			workouts: await loadBlockWorkouts(db, userId, block.id)
		},
		allBlocks: blocks.map(({ id, name }) => ({ id, name }))
	};
}

export async function getSwapOptions(
	db: Db,
	userId: number,
	today: string,
	query: string,
	blockId?: number
) {
	const exercises = await listExercises(db, userId);
	const exercise = resolveExercise(exercises, query);
	const blocks = await getTrainingBlocks(db, userId);
	const block = await findBlock(db, userId, today, blocks, blockId);
	const workouts = block ? await loadBlockWorkouts(db, userId, block.id) : [];

	// Which workouts of the block use each exercise. Skipped workouts were not trained.
	const usedIn = new Map<number, Set<string>>();
	for (const workout of workouts) {
		if (workout.status === 'skipped') continue;
		for (const { exerciseId } of workout.exercises) {
			const titles = usedIn.get(exerciseId) ?? new Set<string>();
			titles.add(workout.title ?? 'Workout');
			usedIn.set(exerciseId, titles);
		}
	}

	const muscles = muscleSet(exercise.primaryMuscle);
	const similar = exercises
		.filter(({ id }) => id !== exercise.id)
		.map((candidate) => ({
			...candidate,
			samePattern:
				exercise.movementPattern !== null && candidate.movementPattern === exercise.movementPattern,
			sameMuscle: [...muscleSet(candidate.primaryMuscle)].some((muscle) => muscles.has(muscle)),
			alreadyInBlock: usedIn.has(candidate.id)
		}))
		.filter(({ samePattern, sameMuscle }) => samePattern || sameMuscle)
		.sort(
			(a, b) =>
				Number(a.alreadyInBlock) - Number(b.alreadyInBlock) ||
				Number(b.samePattern) + Number(b.sameMuscle) - Number(a.samePattern) - Number(a.sameMuscle) ||
				b.timesPerformed - a.timesPerformed
		);

	return {
		exercise: { ...exercise, usedInWorkouts: [...(usedIn.get(exercise.id) ?? [])] },
		similarExercises: similar,
		block: block && {
			...blockSummary(block),
			otherExercises: exercises
				.filter(({ id }) => id !== exercise.id && usedIn.has(id))
				.map(({ id, name, primaryMuscle, movementPattern }) => ({
					id,
					name,
					primaryMuscle,
					movementPattern,
					usedInWorkouts: [...(usedIn.get(id) ?? [])]
				}))
		}
	};
}

/** The muscle field is free text, sometimes a list such as "Chest, Triceps". */
function muscleSet(value: string | null): Set<string> {
	return new Set(
		(value ?? '')
			.toLowerCase()
			.split(/[,/&+]/)
			.map((part) => part.trim())
			.filter(Boolean)
	);
}

function text(value: unknown): string | null {
	return optStr(value)?.trim() || null;
}
