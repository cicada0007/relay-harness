/**
 * THE TASK HORIZON (TEAM-14, D-56, ADMIN_PANEL §3.5): the length of task, in a person's working time, that the agent
 * finishes at 50% and at 80% success. It is METR's measure, applied to the tasks this machine's queues finished.
 *
 * - SIZE. Each verified or parked task is given an estimated human time by the size function (task-size.ts).
 * - FIT. Success (verified, not parked) is fitted against ln(minutes) by logistic regression. The p horizon is where
 *   the fitted curve crosses p: the 50% horizon is its middle, and the 80% one is shorter.
 * - BAND. A bootstrap over the tasks: the fit is repeated on tasks drawn again with replacement, and the band holds the
 *   middle 95% of the horizons those fits give. It says how much the answer depends on which tasks happened to run. It
 *   does NOT include the size function's own error, so the true uncertainty is wider than the band.
 *
 * STABILITY. The fit is a posterior mode under a weakly informative normal prior (Gelman et al., 2008: the predictor
 * centred and scaled to a standard deviation of 0.5, the slope's prior sd 2.5 and the intercept's 10). With a prior the
 * answer stays finite when every task in a resample succeeded, or failed, or the two are perfectly separated by size,
 * where the plain maximum-likelihood fit runs off to infinity. The prior barely moves a fit on enough data.
 *
 * NO ANSWER RATHER THAN A WRONG ONE. Below the minimum sample, when the tasks were all about the same size, when success
 * is not seen to fall as tasks grow (in at least 97.5% of the resamples), or when the 50% point lies far past every task
 * behind it, there is no horizon, and the result says which and why.
 */

/**
 * The fewest sized, finished tasks the fit is attempted on, and the fewest of each outcome among them.
 *
 * WHY THESE. A horizon is where success falls, so the fit needs both outcomes. Logistic regression's bias and interval
 * coverage are usually acceptable from 5 to 9 events of the rarer outcome per fitted slope, and often poor below
 * (Vittinghoff and McCulloch, 2007, relaxing Peduzzi's rule of ten), so at least 5 verified and 5 parked tasks.
 *
 * Thirty in all, from a simulation of this code on tasks of 3 to 300 minutes whose success follows a known curve (a true
 * 50% horizon of 40 or 120 minutes, 200 draws per sample size; docs/task-horizon.md has the table). At 15 tasks, the 95%
 * band held the true horizon only 86% of the time in one of the two cases, and bands were 16 to 119 times wide. At 30,
 * bands held it 95 to 96% of the time, and 79 to 86% of the horizons shown came within a factor of two of the true one.
 * At 50, 91 to 96% did.
 */
export const HORIZON_MIN_TASKS = 30;
export const HORIZON_MIN_EACH = 5;
/** Bootstrap resamples: enough for stable 2.5% and 97.5% points, and quick on a few hundred tasks. */
export const HORIZON_RESAMPLES = 1000;
/** The band's coverage. */
export const HORIZON_LEVEL = 0.95;
/** The sizes must span at least this factor, smallest to largest, for success to be seen to fall with size. */
export const HORIZON_MIN_SPREAD = 2;
/**
 * How far past the tasks behind it a 50% horizon may lie and still be shown: ten times the longest, or a tenth of the
 * shortest. Further out, the number says more about the curve's shape than about any task that ran.
 */
export const HORIZON_MAX_EXTRAPOLATION = 10;

const INTERCEPT_PRIOR_SD = 10;
const SLOPE_PRIOR_SD = 2.5;
/** A fixed seed, so the same tasks always give the same band. */
const SEED = 0x7e14;

export interface HorizonSample {
	/** The task's estimated human time. */
	minutes: number;
	verified: boolean;
}

/** logit P(verified) = intercept + slope · ln(minutes). */
export interface LogisticFit {
	intercept: number;
	slope: number;
}

export interface HorizonPoint {
	minutes: number;
	/**
	 * The band's ends. Each is absent when the band reaches past what the tasks behind it can speak to: below a tenth of
	 * the shortest task, or beyond ten times the longest (HORIZON_MAX_EXTRAPOLATION). It then has no end on that side.
	 */
	low?: number;
	high?: number;
	/** Set when the point lies outside the sizes of the tasks behind it, so it is an extrapolation. */
	outside?: "above" | "below";
}

interface Counts {
	tasks: number;
	verified: number;
	parked: number;
}

export type HorizonResult =
	| (Counts & {
			status: "measured";
			p50: HorizonPoint;
			p80: HorizonPoint;
			fit: LogisticFit;
			/** The shortest and longest task behind it, in estimated minutes. */
			sizes: { minMinutes: number; maxMinutes: number };
	  })
	| (Counts & { status: "too_few"; needs: Counts })
	| (Counts & { status: "no_spread"; sizes: { minMinutes: number; maxMinutes: number } })
	| (Counts & {
			status: "no_decline";
			sizes: { minMinutes: number; maxMinutes: number };
			/** The share of resamples in which success fell with size; 0 when it did not fall in the sample itself. */
			declining: number;
	  })
	| (Counts & {
			status: "out_of_range";
			/** Where the 50% point lies: past the longest task behind it, or short of the shortest. */
			direction: "above" | "below";
			sizes: { minMinutes: number; maxMinutes: number };
	  });

export interface HorizonOptions {
	resamples?: number;
	seed?: number;
	minTasks?: number;
	minEach?: number;
}

export function measureHorizon(samples: readonly HorizonSample[], options: HorizonOptions = {}): HorizonResult {
	const usable = samples.filter((sample) => Number.isFinite(sample.minutes) && sample.minutes > 0);
	const verified = usable.filter((sample) => sample.verified).length;
	const counts: Counts = { tasks: usable.length, verified, parked: usable.length - verified };
	const minTasks = options.minTasks ?? HORIZON_MIN_TASKS;
	const minEach = options.minEach ?? HORIZON_MIN_EACH;
	const needVerified = Math.max(0, minEach - counts.verified);
	const needParked = Math.max(0, minEach - counts.parked);
	if (counts.tasks < minTasks || needVerified > 0 || needParked > 0) {
		return {
			status: "too_few",
			...counts,
			needs: {
				tasks: Math.max(minTasks - counts.tasks, needVerified + needParked),
				verified: needVerified,
				parked: needParked,
			},
		};
	}
	const xs = usable.map((sample) => Math.log(sample.minutes));
	const ys = usable.map((sample) => (sample.verified ? 1 : 0));
	const sizes = { minMinutes: Math.exp(Math.min(...xs)), maxMinutes: Math.exp(Math.max(...xs)) };
	if (sizes.maxMinutes < sizes.minMinutes * HORIZON_MIN_SPREAD) return { status: "no_spread", ...counts, sizes };
	const scale = standardise(xs);
	const scaled = fitScaled(scale.z(xs), ys);
	const at50 = horizonAt(0.5, scaled, scale);
	const at80 = horizonAt(0.8, scaled, scale);
	if (scaled.slope >= 0 || !Number.isFinite(at50) || !Number.isFinite(at80)) {
		return { status: "no_decline", ...counts, sizes, declining: 0 };
	}
	const bands = bootstrap(xs, ys, scale, options.resamples ?? HORIZON_RESAMPLES, options.seed ?? SEED);
	// A slope below zero in this sample could be chance. The horizon is shown only when success falls with size in at
	// least 97.5% of the resamples: the one-sided twin of the 95% band. Without it, tasks whose success has nothing to do
	// with their size showed a bounded "horizon" up to one time in eight (the negative control, docs/task-horizon.md).
	if (bands.declining < 1 - (1 - HORIZON_LEVEL) / 2) {
		return { status: "no_decline", ...counts, sizes, declining: bands.declining };
	}
	const limit = Math.log(HORIZON_MAX_EXTRAPOLATION);
	if (at50 > Math.log(sizes.maxMinutes) + limit) {
		return { status: "out_of_range", ...counts, direction: "above", sizes };
	}
	if (at50 < Math.log(sizes.minMinutes) - limit) {
		return { status: "out_of_range", ...counts, direction: "below", sizes };
	}
	const floor = sizes.minMinutes / HORIZON_MAX_EXTRAPOLATION;
	const ceiling = sizes.maxMinutes * HORIZON_MAX_EXTRAPOLATION;
	const point = (minutes: number, band: { low: number; high: number }): HorizonPoint => ({
		minutes,
		...(band.low >= floor ? { low: band.low } : {}),
		...(band.high <= ceiling ? { high: band.high } : {}),
		...(minutes > sizes.maxMinutes ? { outside: "above" as const } : {}),
		...(minutes < sizes.minMinutes ? { outside: "below" as const } : {}),
	});
	return {
		status: "measured",
		...counts,
		p50: point(Math.exp(at50), bands.p50),
		p80: point(Math.exp(at80), bands.p80),
		fit: unscaled(scaled, scale),
		sizes,
	};
}

/**
 * The logistic fit on ln(minutes), for tests and anyone checking the numbers: the same posterior mode the horizon uses,
 * returned on the unscaled predictor. Undefined when the sizes do not vary.
 */
export function fitLogistic(samples: readonly HorizonSample[]): LogisticFit | undefined {
	const xs = samples.map((sample) => Math.log(sample.minutes));
	const scale = standardise(xs);
	if (scale.width === 0) return undefined;
	const scaled = fitScaled(
		scale.z(xs),
		samples.map((sample) => (sample.verified ? 1 : 0)),
	);
	return unscaled(scaled, scale);
}

/** logit = a + b·(x − center)/width, written as intercept + slope·x. */
function unscaled(fit: LogisticFit, scale: Scale): LogisticFit {
	return { intercept: fit.intercept - (fit.slope * scale.center) / scale.width, slope: fit.slope / scale.width };
}

interface Scale {
	center: number;
	/** Twice the standard deviation, so the scaled predictor has a standard deviation of 0.5 (Gelman et al.). */
	width: number;
	z(xs: readonly number[]): number[];
}

function standardise(xs: readonly number[]): Scale {
	const center = xs.reduce((sum, x) => sum + x, 0) / xs.length;
	const sd = Math.sqrt(xs.reduce((sum, x) => sum + (x - center) ** 2, 0) / xs.length);
	const width = 2 * sd;
	return { center, width, z: (values) => values.map((x) => (width > 0 ? (x - center) / width : 0)) };
}

/** ln(minutes) where the fitted curve crosses p, or ±Infinity when a flat or rising curve never falls to it. */
function horizonAt(p: number, fit: LogisticFit, scale: Scale): number {
	const target = Math.log(p / (1 - p));
	if (fit.slope >= 0) return fit.intercept >= target ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
	return scale.center + (scale.width * (target - fit.intercept)) / fit.slope;
}

function sigmoid(eta: number): number {
	if (eta >= 0) return 1 / (1 + Math.exp(-eta));
	const e = Math.exp(eta);
	return e / (1 + e);
}

/** ln(1 + e^eta) without overflow. */
function softplus(eta: number): number {
	return eta > 0 ? eta + Math.log1p(Math.exp(-eta)) : Math.log1p(Math.exp(eta));
}

function logPosterior(z: readonly number[], y: readonly number[], a: number, b: number): number {
	let total = -(a * a) / (2 * INTERCEPT_PRIOR_SD ** 2) - (b * b) / (2 * SLOPE_PRIOR_SD ** 2);
	for (let i = 0; i < z.length; i++) {
		const eta = a + b * z[i];
		total += y[i] * eta - softplus(eta);
	}
	return total;
}

/**
 * The posterior mode by Newton's method with step halving. The log posterior is strictly concave (the prior adds to its
 * curvature everywhere), so this converges from zero on any data, separated or not.
 */
function fitScaled(z: readonly number[], y: readonly number[]): LogisticFit {
	let a = 0;
	let b = 0;
	let current = logPosterior(z, y, a, b);
	for (let iteration = 0; iteration < 100; iteration++) {
		let ga = -a / INTERCEPT_PRIOR_SD ** 2;
		let gb = -b / SLOPE_PRIOR_SD ** 2;
		let haa = 1 / INTERCEPT_PRIOR_SD ** 2;
		let hab = 0;
		let hbb = 1 / SLOPE_PRIOR_SD ** 2;
		for (let i = 0; i < z.length; i++) {
			const p = sigmoid(a + b * z[i]);
			const w = p * (1 - p);
			const r = y[i] - p;
			ga += r;
			gb += r * z[i];
			haa += w;
			hab += w * z[i];
			hbb += w * z[i] * z[i];
		}
		const det = haa * hbb - hab * hab;
		const da = (hbb * ga - hab * gb) / det;
		const db = (haa * gb - hab * ga) / det;
		let step = 1;
		let next = logPosterior(z, y, a + da, b + db);
		while (next < current && step > 1e-6) {
			step /= 2;
			next = logPosterior(z, y, a + step * da, b + step * db);
		}
		a += step * da;
		b += step * db;
		current = next;
		if (Math.max(Math.abs(step * da), Math.abs(step * db)) < 1e-10) break;
	}
	return { intercept: a, slope: b };
}

/** The middle HORIZON_LEVEL of the resampled horizons, at 50% and at 80%, and how often success fell with size. */
function bootstrap(
	xs: readonly number[],
	ys: readonly number[],
	scale: Scale,
	resamples: number,
	seed: number,
): { p50: { low: number; high: number }; p80: { low: number; high: number }; declining: number } {
	const random = mulberry32(seed);
	const z = scale.z(xs);
	const at50: number[] = [];
	const at80: number[] = [];
	const drawnZ = new Array<number>(z.length);
	const drawnY = new Array<number>(z.length);
	let declining = 0;
	for (let r = 0; r < resamples; r++) {
		for (let i = 0; i < z.length; i++) {
			const pick = Math.floor(random() * z.length);
			drawnZ[i] = z[pick];
			drawnY[i] = ys[pick];
		}
		// The scale stays the full sample's, so the prior means the same in every resample.
		const fit = fitScaled(drawnZ, drawnY);
		if (fit.slope < 0) declining++;
		at50.push(horizonAt(0.5, fit, scale));
		at80.push(horizonAt(0.8, fit, scale));
	}
	return { p50: band(at50), p80: band(at80), declining: declining / resamples };
}

/** The ends in minutes: 0 or Infinity where a resample's curve never falls to the point (horizonAt). */
function band(logMinutes: number[]): { low: number; high: number } {
	const sorted = [...logMinutes].sort((left, right) => left - right);
	const tail = (1 - HORIZON_LEVEL) / 2;
	const rank = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
	return { low: Math.exp(rank(tail)), high: Math.exp(rank(1 - tail)) };
}

/** A small seeded generator (mulberry32), so a band is the same every time it is computed from the same tasks. */
export function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
