/**
 * Edits the MCP tools can make (`$lib/server/mcp/tools`). Every function checks ownership first and
 * throws `LookupError`, whose message the AI sees, when something is missing or not allowed.
 *
 * Workouts and routines have the same shape (parent → exercises → sets), so most edits work on
 * either `kind`. "Entry" means one exercise inside a workout or routine. Nothing here deletes a
 * workout, routine, block or catalog exercise; removed entries and sets are soft-deleted.
 */

import { bind, placeholders, run, selectAll, selectOne, type Db } from '$lib/server/db';
import { optStr, reqInt, reqStr, type Row } from '$lib/types';
import {
	LookupError,
	findBlock,
	getRoutineDetail,
	getWorkoutById,
	listExercises,
	resolveExercise
} from './assistant';
import { getBlockWeek, getTrainingBlocks } from './blocks';
import {
	createExercise as insertExercise,
	getExercise,
	getMovementPatterns,
	updateExercise as writeExercise
} from './catalog';
import { getRoutine } from './routines';
import { handleWorkout, saveWorkoutExercise } from './workouts';

export type Kind = 'workout' | 'routine';

/** Table and column names per kind. Internal literals only: they are interpolated into SQL. */
const TABLES = {
	workout: {
		parents: 'workouts',
		entries: 'workout_exercises',
		sets: 'workout_sets',
		parentId: 'workout_id',
		entryId: 'workout_exercise_id'
	},
	routine: {
		parents: 'routines',
		entries: 'routine_exercises',
		sets: 'routine_sets',
		parentId: 'routine_id',
		entryId: 'routine_exercise_id'
	}
} as const;

export interface SetEdit {
	/** Leave out to add a set at the end. */
	readonly set_id?: number;
	readonly target_reps?: number | null;
	readonly target_weight?: number | null;
	readonly actual_reps?: number | null;
	readonly actual_weight?: number | null;
	readonly set_type?: string;
	readonly notes?: string | null;
}

const SET_COLUMNS = [
	'target_reps',
	'target_weight',
	'actual_reps',
	'actual_weight',
	'set_type',
	'notes'
] as const;

/** The columns an edit mentions; anything it leaves out keeps its value. */
function setColumns(kind: Kind, edit: SetEdit) {
	const columns = SET_COLUMNS.filter((column) => edit[column] !== undefined);
	if (kind === 'routine' && columns.some((column) => column.startsWith('actual_'))) {
		throw new LookupError('A routine is a plan: it has target reps and weight, but no actual ones.');
	}
	return columns;
}

function insertSet(db: Db, kind: Kind, entry: { sql: string; values: number[] }, edit: SetEdit) {
	const { sets, entryId } = TABLES[kind];
	const columns = setColumns(kind, edit);
	return bind(
		db,
		`INSERT INTO ${sets} (${[entryId, 'set_number', ...columns].join(', ')})
		SELECT entry.id,
			(SELECT COALESCE(MAX(set_number), 0) + 1 FROM ${sets} WHERE ${entryId} = entry.id AND is_deleted = 0)
			${columns.map(() => ', ?').join('')}
		FROM (${entry.sql}) AS entry`,
		[...columns.map((column) => edit[column]), ...entry.values]
	);
}

async function requireParent(db: Db, userId: number, kind: Kind, id: number): Promise<void> {
	const row = await selectOne(
		db,
		`SELECT id FROM ${TABLES[kind].parents} WHERE id = ? AND user_id = ? AND is_deleted = 0`,
		[id, userId]
	);
	if (!row) throw new LookupError(`There is no ${kind} with id ${id}.`);
}

/** Returns the id of the workout or routine the entry belongs to. */
async function requireEntry(db: Db, userId: number, kind: Kind, id: number): Promise<number> {
	const { parents, entries, parentId } = TABLES[kind];
	const row = await selectOne(
		db,
		`SELECT p.id FROM ${entries} e INNER JOIN ${parents} p ON p.id = e.${parentId}
		WHERE e.id = ? AND e.is_deleted = 0 AND p.user_id = ? AND p.is_deleted = 0`,
		[id, userId]
	);
	if (!row) throw new LookupError(`There is no ${kind} exercise with entry id ${id}.`);
	return reqInt(row.id);
}

function readParent(db: Db, userId: number, kind: Kind, id: number) {
	return kind === 'workout' ? getWorkoutById(db, userId, id) : getRoutineDetail(db, userId, id);
}

export async function addEntry(
	db: Db,
	userId: number,
	kind: Kind,
	parentId: number,
	query: string,
	sets: SetEdit[]
) {
	await requireParent(db, userId, kind, parentId);
	const exercise = resolveExercise(await listExercises(db, userId), query);
	const tables = TABLES[kind];
	// One atomic batch: the sets address the entry inserted just before them.
	await db.batch([
		bind(
			db,
			`INSERT INTO ${tables.entries} (${tables.parentId}, exercise_id, sort_order)
			SELECT ?, ?, COALESCE(MAX(sort_order), 0) + 1 FROM ${tables.entries}
			WHERE ${tables.parentId} = ? AND is_deleted = 0`,
			[parentId, exercise.id, parentId]
		),
		...sets.map((set) =>
			insertSet(
				db,
				kind,
				{ sql: `SELECT MAX(id) AS id FROM ${tables.entries} WHERE ${tables.parentId} = ?`, values: [parentId] },
				{ ...set, set_id: undefined }
			)
		)
	]);
	return readParent(db, userId, kind, parentId);
}

export async function editEntry(
	db: Db,
	userId: number,
	kind: Kind,
	entryId: number,
	edit: {
		sets?: SetEdit[];
		removeSetIds?: number[];
		notes?: string | null;
		targetRest?: string | null;
	}
) {
	const parentId = await requireEntry(db, userId, kind, entryId);
	const tables = TABLES[kind];
	const sets = edit.sets ?? [];
	const removeSetIds = edit.removeSetIds ?? [];

	const existing = new Set(
		(
			await selectAll(db, `SELECT id FROM ${tables.sets} WHERE ${tables.entryId} = ? AND is_deleted = 0`, [
				entryId
			])
		).map((row) => reqInt(row.id))
	);
	for (const id of [...sets.flatMap(({ set_id }) => set_id ?? []), ...removeSetIds]) {
		if (!existing.has(id)) throw new LookupError(`Set ${id} is not part of this exercise. Nothing was changed.`);
	}

	const statements: D1PreparedStatement[] = [];
	if (edit.notes !== undefined) {
		statements.push(bind(db, `UPDATE ${tables.entries} SET notes = ? WHERE id = ?`, [edit.notes, entryId]));
	}
	if (edit.targetRest !== undefined) {
		statements.push(
			bind(db, `UPDATE ${tables.entries} SET target_rest = ? WHERE id = ?`, [edit.targetRest, entryId])
		);
	}
	for (const id of removeSetIds) {
		statements.push(bind(db, `UPDATE ${tables.sets} SET is_deleted = 1 WHERE id = ?`, [id]));
	}
	for (const set of sets) {
		if (set.set_id === undefined) {
			statements.push(insertSet(db, kind, { sql: 'SELECT ? AS id', values: [entryId] }, set));
			continue;
		}
		const columns = setColumns(kind, set);
		if (columns.length === 0) continue;
		statements.push(
			bind(
				db,
				`UPDATE ${tables.sets} SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
				[...columns.map((column) => set[column]), set.set_id]
			)
		);
	}
	if (statements.length === 0) throw new LookupError('Nothing to change was given.');
	await db.batch(statements);

	// Logging the last set completes a workout, exactly as it does in the app.
	if (sets.some((set) => set.actual_reps != null || set.actual_weight != null)) {
		await saveWorkoutExercise(db, userId, entryId, []);
	}
	return readParent(db, userId, kind, parentId);
}

export async function removeEntry(db: Db, userId: number, kind: Kind, entryId: number) {
	const parentId = await requireEntry(db, userId, kind, entryId);
	await run(bind(db, `UPDATE ${TABLES[kind].entries} SET is_deleted = 1 WHERE id = ?`, [entryId]));
	return readParent(db, userId, kind, parentId);
}

/**
 * Replaces one exercise with another in workouts that are still planned, and in routines when asked.
 * With neither list, every planned workout of the current block. Workouts that were completed or
 * where the exercise is already logged keep it: that is history, not a plan.
 */
export async function swapExercise(
	db: Db,
	userId: number,
	today: string,
	input: { from: string; to: string; workoutIds?: number[]; routineIds?: number[]; keepWeights: boolean }
) {
	const exercises = await listExercises(db, userId);
	const from = resolveExercise(exercises, input.from);
	const to = resolveExercise(exercises, input.to);
	if (from.id === to.id) throw new LookupError('Both names are the same exercise.');

	const workoutIds = input.workoutIds ?? [];
	const routineIds = input.routineIds ?? [];
	let where = `w.id IN (${placeholders(workoutIds.length)})`;
	let params = workoutIds;
	if (workoutIds.length === 0 && routineIds.length === 0) {
		const block = await findBlock(db, userId, today, await getTrainingBlocks(db, userId));
		if (!block) throw new LookupError('There is no training block. Say which workout ids to change.');
		where = `w.status = 'planned' AND w.block_week_id IN
			(SELECT id FROM block_weeks WHERE training_block_id = ? AND is_deleted = 0)`;
		params = [block.id];
	}

	const changed: { kind: Kind; id: number; title: string }[] = [];
	const skipped: { kind: Kind; id: number; title: string; reason: string }[] = [];
	const statements: D1PreparedStatement[] = [];

	const plan = (kind: Kind, row: Row) => {
		const item = { kind, id: reqInt(row.parent_id), title: reqStr(row.title) };
		const reason = row.logged
			? 'already done or logged'
			: row.has_target
				? `already contains ${to.name}`
				: null;
		if (reason) {
			skipped.push({ ...item, reason });
			return;
		}
		changed.push(item);
		const { entries, sets, entryId } = TABLES[kind];
		statements.push(bind(db, `UPDATE ${entries} SET exercise_id = ? WHERE id = ?`, [to.id, row.entry_id]));
		if (!input.keepWeights) {
			statements.push(bind(db, `UPDATE ${sets} SET target_weight = NULL WHERE ${entryId} = ?`, [row.entry_id]));
		}
	};

	if (params.length > 0) {
		const rows = await selectAll(
			db,
			`SELECT we.id AS entry_id, w.id AS parent_id, w.title,
				(w.status != 'planned' OR EXISTS (SELECT 1 FROM workout_sets ws
					WHERE ws.workout_exercise_id = we.id AND ws.is_deleted = 0
						AND (ws.actual_reps IS NOT NULL OR ws.actual_weight IS NOT NULL))) AS logged,
				EXISTS (SELECT 1 FROM workout_exercises o
					WHERE o.workout_id = w.id AND o.exercise_id = ? AND o.is_deleted = 0) AS has_target
			FROM workout_exercises we
			INNER JOIN workouts w ON w.id = we.workout_id
			WHERE we.exercise_id = ? AND we.is_deleted = 0 AND w.user_id = ? AND w.is_deleted = 0 AND ${where}
			ORDER BY w.id, we.id`,
			[to.id, from.id, userId, ...params]
		);
		rows.forEach((row) => plan('workout', row));
	}
	if (routineIds.length > 0) {
		const rows = await selectAll(
			db,
			`SELECT re.id AS entry_id, r.id AS parent_id, r.name AS title, 0 AS logged,
				EXISTS (SELECT 1 FROM routine_exercises o
					WHERE o.routine_id = r.id AND o.exercise_id = ? AND o.is_deleted = 0) AS has_target
			FROM routine_exercises re
			INNER JOIN routines r ON r.id = re.routine_id
			WHERE re.exercise_id = ? AND re.is_deleted = 0 AND r.user_id = ? AND r.is_deleted = 0
				AND r.id IN (${placeholders(routineIds.length)})
			ORDER BY r.id, re.id`,
			[to.id, from.id, userId, ...routineIds]
		);
		rows.forEach((row) => plan('routine', row));
	}

	if (statements.length > 0) await db.batch(statements);
	return {
		from: from.name,
		to: to.name,
		changed,
		skipped,
		targetWeights: input.keepWeights ? 'kept' : 'cleared, because they belonged to the old exercise'
	};
}

export async function createWorkout(
	db: Db,
	userId: number,
	input: { title: string; plannedOn: string; routineId?: number; blockWeekId?: number }
) {
	if (input.routineId !== undefined && !(await getRoutine(db, input.routineId, userId))) {
		throw new LookupError(`There is no routine with id ${input.routineId}.`);
	}
	if (input.blockWeekId !== undefined) {
		const week = await getBlockWeek(db, input.blockWeekId, userId);
		if (!week || week.isDeleted) throw new LookupError(`There is no block week with id ${input.blockWeekId}.`);
	}
	return getWorkoutById(db, userId, await handleWorkout(db, userId, input));
}

const WORKOUT_COLUMNS = ['title', 'planned_on', 'performed_on', 'status', 'notes'] as const;
export type WorkoutEdit = Partial<Record<(typeof WORKOUT_COLUMNS)[number], string | null>>;

export async function updateWorkout(db: Db, userId: number, workoutId: number, edit: WorkoutEdit) {
	await requireParent(db, userId, 'workout', workoutId);
	const columns = WORKOUT_COLUMNS.filter((column) => edit[column] !== undefined);
	if (columns.length === 0) throw new LookupError('Nothing to change was given.');
	await run(
		bind(
			db,
			`UPDATE workouts SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ? AND user_id = ?`,
			[...columns.map((column) => edit[column]), workoutId, userId]
		)
	);
	return getWorkoutById(db, userId, workoutId);
}

export interface ExerciseEdit {
	readonly name?: string;
	readonly equipment?: string;
	readonly primary_muscle?: string;
	readonly movement_pattern?: string;
	readonly description?: string;
	readonly notes?: string;
}

async function movementPatternId(db: Db, name: string | undefined): Promise<number | null> {
	if (!name?.trim()) return null;
	const patterns = await getMovementPatterns(db);
	const match = patterns.find((pattern) => pattern.name.toLowerCase() === name.trim().toLowerCase());
	if (match) return match.id;
	throw new LookupError(
		`There is no movement pattern "${name}". Choose from: ${patterns.map((pattern) => pattern.name).join(', ')}.`
	);
}

async function requireFreeName(db: Db, userId: number, name: string, exceptId?: number): Promise<void> {
	const wanted = name.trim().toLowerCase();
	const taken = (await listExercises(db, userId)).find(
		(exercise) => exercise.id !== exceptId && exercise.name.toLowerCase() === wanted
	);
	if (taken) throw new LookupError(`"${taken.name}" already exists (id ${taken.id}).`);
}

async function readExercise(db: Db, userId: number, id: number) {
	return resolveExercise(await listExercises(db, userId), String(id));
}

export async function createExercise(db: Db, userId: number, input: ExerciseEdit & { name: string }) {
	await requireFreeName(db, userId, input.name);
	const id = await insertExercise(db, userId, {
		name: input.name,
		equipment: input.equipment,
		primaryMuscle: input.primary_muscle,
		movementPatternId: await movementPatternId(db, input.movement_pattern),
		description: input.description,
		notes: input.notes
	});
	return readExercise(db, userId, id);
}

export async function updateExercise(db: Db, userId: number, query: string, edit: ExerciseEdit) {
	const { id } = resolveExercise(await listExercises(db, userId), query);
	const current = await getExercise(db, id, userId);
	if (!current) throw new LookupError(`There is no exercise with id ${id}.`);
	if (edit.name !== undefined) await requireFreeName(db, userId, edit.name, id);
	await writeExercise(db, userId, {
		id,
		name: edit.name?.trim() ?? current.name,
		equipment: edit.equipment ?? optStr(current.equipment),
		primaryMuscle: edit.primary_muscle ?? optStr(current.primaryMuscle),
		movementPatternId:
			edit.movement_pattern === undefined
				? current.movementPatternId
				: await movementPatternId(db, edit.movement_pattern),
		description: edit.description ?? optStr(current.description),
		notes: edit.notes ?? optStr(current.notes)
	});
	return readExercise(db, userId, id);
}
