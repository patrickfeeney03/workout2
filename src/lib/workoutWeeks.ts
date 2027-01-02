/** Splits the workouts list into the week being trained now and everything before and after it. */

export interface WeekGroup<T> {
	readonly weekId: number | null;
	/** Earliest and latest workout date in the group, or '' when undated. */
	first: string;
	last: string;
	readonly items: T[];
}

export interface WorkoutWeeks<T> {
	readonly upcoming: WeekGroup<T>[];
	readonly current: WeekGroup<T>[];
	readonly earlier: WeekGroup<T>[];
	/** Which week `current` is: this calendar week, or the nearest one when nothing falls in it. */
	readonly currentIs: 'this' | 'latest' | 'next';
}

/** Monday of the week `date` (YYYY-MM-DD) falls in, plus `offset` days. */
function monday(date: string, offset = 0): string {
	const day = new Date(`${date}T00:00:00Z`);
	if (Number.isNaN(day.getTime())) return '';
	day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7) + offset);
	return day.toISOString().slice(0, 10);
}

/**
 * `items` must be ordered newest first, and every group keeps that order. Consecutive workouts of
 * one block week form a group; workouts without a block week are grouped by calendar week.
 *
 * A block week is current when any of its workouts falls in today's Monday to Sunday, so nothing
 * planned for this week is ever hidden, even if block weeks do not start on a Monday.
 */
export function splitWorkoutWeeks<T>(
	items: readonly T[],
	today: string,
	read: (item: T) => { weekId: number | null; date: string }
): WorkoutWeeks<T> {
	const groups: WeekGroup<T>[] = [];
	for (const item of items) {
		const { weekId, date } = read(item);
		const last = groups.at(-1);
		const sameWeek =
			last && last.weekId === weekId && (weekId !== null || monday(last.last) === monday(date));
		if (sameWeek) {
			last.items.push(item);
			if (date < last.first) last.first = date;
			if (date > last.last) last.last = date;
		} else {
			groups.push({ weekId, first: date, last: date, items: [item] });
		}
	}

	const start = monday(today);
	const end = monday(today, 6);
	let picked = groups.filter((group) => group.first <= end && group.last >= start);
	let currentIs: WorkoutWeeks<T>['currentIs'] = 'this';
	if (picked.length === 0) {
		const latest = groups.find((group) => group.last < start);
		const next = groups.findLast((group) => group.first > end);
		currentIs = latest ? 'latest' : 'next';
		picked = [latest ?? next].filter((group) => group !== undefined);
	}

	// A week can be split in the list by a workout from another week: keep its parts together.
	const weekIds = new Set(picked.map(({ weekId }) => weekId).filter((id) => id !== null));
	const current = groups.filter(
		(group) => picked.includes(group) || (group.weekId !== null && weekIds.has(group.weekId))
	);
	const rest = groups.filter((group) => !current.includes(group));
	return {
		upcoming: rest.filter((group) => group.first > end),
		current,
		earlier: rest.filter((group) => group.first <= end),
		currentIs
	};
}

/** Whether a workout is still to come: dated after `today` (YYYY-MM-DD) and not completed early. */
export function isUpcomingWorkout(
	workout: { status: string | null; performedOn: string | null; plannedOn: string | null },
	today: string
): boolean {
	const date = (workout.performedOn?.trim() || workout.plannedOn?.trim() || '').slice(0, 10);
	return workout.status !== 'completed' && date > today;
}
