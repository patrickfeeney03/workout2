import { describe, expect, it } from 'vitest';
import { isUpcomingWorkout, splitWorkoutWeeks } from '$lib/workoutWeeks';

type Item = [date: string, weekId: number | null];
// 2026-12-23 is a Wednesday: its week runs from the 21st to the 27th.
const split = (items: Item[], today = '2026-12-23') => {
	const result = splitWorkoutWeeks(items, today, ([date, weekId]) => ({ date, weekId }));
	const dates = (groups: { items: Item[] }[]) => groups.map((group) => group.items.map(([date]) => date.slice(5)));
	return {
		upcoming: dates(result.upcoming),
		current: dates(result.current),
		earlier: dates(result.earlier),
		is: result.currentIs
	};
};

const WEEKS: Item[] = [
	['2027-01-05', 4],
	['2026-12-29', 3],
	['2026-12-25', 2],
	['2026-12-22', 2],
	['2026-12-15', 1]
];

describe('splitWorkoutWeeks', () => {
	it('shows only the current week', () => {
		expect(split(WEEKS)).toEqual({
			upcoming: [['01-05'], ['12-29']],
			current: [['12-25', '12-22']],
			earlier: [['12-15']],
			is: 'this'
		});
	});

	it('moves on at Monday, even before the first workout of the week', () => {
		expect(split(WEEKS, '2026-12-27').current).toEqual([['12-25', '12-22']]);
		expect(split(WEEKS, '2026-12-28').current).toEqual([['12-29']]);
	});

	it('falls back to the latest past week, then to the next one', () => {
		expect(split([['2027-01-05', 4], ['2026-12-15', 2], ['2026-12-08', 1]])).toEqual({
			upcoming: [['01-05']],
			current: [['12-15']],
			earlier: [['12-08']],
			is: 'latest'
		});
		expect(split([['2027-01-12', 5], ['2027-01-05', 4]])).toMatchObject({
			upcoming: [['01-12']],
			current: [['01-05']],
			is: 'next'
		});
		expect(split([])).toMatchObject({ upcoming: [], current: [], earlier: [] });
	});

	it('groups workouts without a block week by calendar week', () => {
		expect(split([['2026-12-30', null], ['2026-12-23', null], ['2026-12-21', null], ['2026-12-20', null], ['', null]])).toMatchObject({
			upcoming: [['12-30']],
			current: [['12-23', '12-21']],
			earlier: [['12-20'], ['']]
		});
	});

	it('keeps a week together when its workouts are spread out or interleaved', () => {
		expect(split([['2026-12-29', 2], ['2026-12-28', 3], ['2026-12-23', 2]])).toMatchObject({
			upcoming: [['12-28']],
			current: [['12-29'], ['12-23']]
		});
	});
});

describe('isUpcomingWorkout', () => {
	const upcoming = (plannedOn: string | null, status = 'planned', performedOn: string | null = null) =>
		isUpcomingWorkout({ plannedOn, status, performedOn }, '2026-12-23');

	it('is true only after today, even later in the same week', () => {
		expect(upcoming('2026-12-24')).toBe(true);
		expect(upcoming('2026-12-23')).toBe(false);
		expect(upcoming('2026-12-22')).toBe(false);
		expect(upcoming(null)).toBe(false);
	});

	it('keeps workouts done ahead of their planned date in the past', () => {
		expect(upcoming('2026-12-25', 'completed')).toBe(false);
		expect(upcoming('2026-12-25', 'planned', '2026-12-22')).toBe(false);
	});
});
