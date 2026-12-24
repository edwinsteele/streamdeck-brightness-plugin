import { action, DialAction, DialDownEvent, DialRotateEvent, SingletonAction, WillAppearEvent } from "@elgato/streamdeck";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import streamDeck from "@elgato/streamdeck";

const execFileAsync = promisify(execFile);

/** Brightness step per dial detent, in percent. Values are always rounded to a multiple of this. */
const STEP = 10;

/** Lunar's own CLI: used both to read brightness and to apply exact (rounded) values. */
const LUNAR_BIN = "/Users/esteele/.local/bin/lunar";

/** Brightness every display is set to when the Mac is unlocked or wakes, in percent. */
const UNLOCK_BRIGHTNESS = 30;

/**
 * Waits before each write made after an unlock. Lunar samples each display as it wakes, which can
 * read as 0 while the Studio Display's backlight is still coming up, and then re-applies that
 * sample repeatedly until about 17s after the wake event. A single write could be overwritten, or
 * fail because DDC isn't ready yet, so repeat it until after Lunar has finished.
 */
const UNLOCK_WRITE_DELAYS_MS = [0, 5000, 15000];

/** How long to leave the last unlock write to land before reading the brightness back. */
const UNLOCK_VERIFY_DELAY_MS = 2000;

type DialSettings = {
	/** Fuzzy display name, matched the same way lunar-brightness.sh matches it. */
	displayName?: string;
	/** Brightness to restore to on the next press, set only while the display is blacked out. */
	previousBrightness?: number;
};

type RotateState = {
	pendingTicks: number;
	busy: boolean;
};

type WriteState = {
	pendingTarget: number | undefined;
	writing: boolean;
	/** Resolves once every write queued so far has finished. */
	drained: Promise<void>;
};

type UnlockRun = {
	/** Brightness to keep re-applying: UNLOCK_BRIGHTNESS until a dial is used, then what it chose. */
	target: number;
	/** Set when a dial is used, so a read-back already in progress is known to be out of date. */
	changed: boolean;
	/** Dials showing this display, by action id. More than one can be bound to the same display. */
	dials: Map<string, DialAction<DialSettings>>;
};

function round10(value: number): number {
	return Math.round(value / STEP) * STEP;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Encoder action bound to one Stream Deck+ dial. Each dial instance is configured (via the
 * property inspector) with the Lunar display name it should control.
 *
 * - Rotating the dial adjusts that monitor's brightness in 10% steps.
 * - Pressing the dial blacks the monitor out (0%); pressing again restores the brightness it had
 *   beforehand.
 * - Unlocking or waking the Mac sets the monitor to UNLOCK_BRIGHTNESS.
 * - The touch strip above the dial shows the monitor name, current brightness (rounded to the
 *   nearest 10%), and a level bar.
 *
 * The touch strip and the in-memory brightness cache update the instant a target is computed;
 * the actual `lunar` write happens in the background (see queueWrite), so a fast multi-step twist
 * feels immediate instead of waiting on a subprocess round-trip per detent.
 */
@action({ UUID: "com.esteele.monitorbrightness.dial" })
export class MonitorBrightnessDial extends SingletonAction<DialSettings> {
	private readonly rotateState = new Map<string, RotateState>();

	/** Last known (rounded) brightness per display, so rotation doesn't need a read before every write. */
	private readonly brightnessCache = new Map<string, number>();

	/** Per-display hardware write queue, so writes apply in order without blocking the UI on them. */
	private readonly writeState = new Map<string, WriteState>();

	/** Current unlock run per display. Replaced by a newer unlock, removed once it has read back. */
	private readonly unlockRuns = new Map<string, UnlockRun>();

	/** In-flight `lunar refresh-displays` call, if any, shared so concurrent failures don't each trigger their own. */
	private refreshingDisplays: Promise<void> | undefined;

	constructor() {
		super();

		// Despite its name, this also fires about 3s after the screen is unlocked, even if only the
		// displays slept. onWillAppear doesn't re-fire then, so this is the only cue to reset.
		streamDeck.system.onSystemDidWakeUp(() => {
			const runs = new Map<string, UnlockRun>();
			for (const instance of this.actions) {
				if (!instance.isDial()) continue;

				void instance.getSettings().then(({ displayName }) => {
					if (displayName) void this.joinUnlockRun(runs, instance, displayName);
				});
			}
		});
	}

	override async onWillAppear(ev: WillAppearEvent<DialSettings>): Promise<void> {
		const { action } = ev;
		if (!action.isDial()) return;

		const { displayName } = ev.payload.settings;
		if (!displayName) {
			await action.setFeedback({ title: "Set display", value: "--", indicator: { value: 0 } });
			return;
		}

		// Lunar's value can't be trusted until the unlock run ends, so show the run's target instead.
		const run = this.unlockRuns.get(displayName);
		if (run) {
			run.dials.set(action.id, action);
			await this.applyFeedback(action, displayName, run.target);
			return;
		}

		const brightness = await this.syncBrightness(displayName);
		await this.applyFeedback(action, displayName, brightness);
	}

	override onDialRotate(ev: DialRotateEvent<DialSettings>): void {
		const { action } = ev;
		if (!action.isDial()) return;

		const { displayName } = ev.payload.settings;
		if (!displayName) return;

		const state = this.getRotateState(action.id);
		state.pendingTicks += ev.payload.ticks;

		if (state.busy) return;
		void this.drainRotation(action, displayName, state);
	}

	override async onDialDown(ev: DialDownEvent<DialSettings>): Promise<void> {
		const { action } = ev;
		if (!action.isDial()) return;

		const { displayName, previousBrightness } = ev.payload.settings;
		if (!displayName) return;

		// Avoid racing a press against an in-flight rotation on the same dial.
		const state = this.getRotateState(action.id);
		if (state.busy) return;
		state.busy = true;

		try {
			let target: number;

			if (previousBrightness === undefined) {
				const current = await this.getCurrentBrightness(displayName);
				if (current === undefined) {
					await action.setFeedback({ title: displayName, value: "ERR", indicator: { value: 0 } });
					return;
				}

				target = 0;
				await action.setSettings({ displayName, previousBrightness: current });
			} else {
				target = previousBrightness;
				await action.setSettings({ displayName });
			}

			await this.applyTarget(action, displayName, target);
		} finally {
			state.busy = false;
		}
	}

	/**
	 * Applies queued dial ticks one batch at a time. Rotating the dial fires many events in quick
	 * succession, so ticks that arrive while a batch is in flight are coalesced into the next one
	 * instead of racing. Each batch computes its target from the in-memory cache (not a fresh
	 * read) and updates the touch strip immediately; the hardware write is queued separately.
	 */
	private async drainRotation(action: DialAction<DialSettings>, displayName: string, state: RotateState): Promise<void> {
		state.busy = true;
		try {
			// A manual rotation means the user is taking direct control, so drop any pending
			// blackout restore point rather than let a later press jump back to a stale value.
			await action.setSettings({ displayName });

			while (state.pendingTicks !== 0) {
				const ticks = state.pendingTicks;
				state.pendingTicks = 0;

				const current = await this.getCurrentBrightness(displayName);
				if (current === undefined) continue;

				const target = Math.max(0, Math.min(100, current + ticks * STEP));
				await this.applyTarget(action, displayName, target);
			}
		} finally {
			state.busy = false;
		}
	}

	/** Applies a brightness chosen with the dial, which an unlock run in progress then holds instead. */
	private async applyTarget(action: DialAction<DialSettings>, displayName: string, target: number): Promise<void> {
		this.brightnessCache.set(displayName, target);
		const run = this.unlockRuns.get(displayName);
		if (run) {
			run.target = target;
			run.changed = true;
		}

		this.queueWrite(displayName, target);
		await this.applyFeedback(action, displayName, target);
	}

	/** Adds a dial to its display's run for this unlock (`runs`), starting the run if it's the first. */
	private async joinUnlockRun(runs: Map<string, UnlockRun>, action: DialAction<DialSettings>, displayName: string): Promise<void> {
		let run = runs.get(displayName);
		if (!run) {
			run = { target: UNLOCK_BRIGHTNESS, changed: false, dials: new Map() };
			runs.set(displayName, run);
			this.unlockRuns.set(displayName, run);
			void this.holdUnlockTarget(displayName, run);
		}
		run.dials.set(action.id, action);

		// The display is no longer blacked out, so drop any restore point from before the lock.
		await action.setSettings({ displayName });
		await this.applyFeedback(action, displayName, run.target);
	}

	/** Keeps a display at the run's target while Lunar settles, then shows what it ended up at. */
	private async holdUnlockTarget(displayName: string, run: UnlockRun): Promise<void> {
		const superseded = () => this.unlockRuns.get(displayName) !== run;

		for (const wait of UNLOCK_WRITE_DELAYS_MS) {
			await delay(wait);
			if (superseded()) return;
			this.queueWrite(displayName, run.target);
		}

		// Show what the display really ended up at, or ERR if Lunar can't reach it. Start again if a
		// dial is used meanwhile, because the value read may be from before its write.
		let raw: number | undefined;
		do {
			run.changed = false;
			await this.getWriteState(displayName).drained;
			await delay(UNLOCK_VERIFY_DELAY_MS);
			if (superseded()) return;
			raw = await this.queryBrightness(displayName);
			if (superseded()) return;
		} while (run.changed);
		this.unlockRuns.delete(displayName);

		streamDeck.logger.info(`After unlock, "${displayName}" is at ${raw ?? "unknown"}% (set to ${run.target}%)`);
		const brightness = raw === undefined ? undefined : round10(raw);
		if (brightness === undefined) {
			this.brightnessCache.delete(displayName);
		} else {
			this.brightnessCache.set(displayName, brightness);
		}
		await Promise.all([...run.dials.values()].map((dial) => this.applyFeedback(dial, displayName, brightness)));
	}

	private async applyFeedback(action: DialAction<DialSettings>, displayName: string, brightness: number | undefined): Promise<void> {
		if (brightness === undefined) {
			await action.setFeedback({ title: displayName, value: "ERR", indicator: { value: 0 } });
			return;
		}

		await action.setFeedback({
			title: displayName,
			value: `${brightness}%`,
			indicator: { value: brightness }
		});
	}

	/**
	 * Returns the unlock run's target or the cached brightness if known, otherwise falls back to a
	 * live read (and caches it).
	 */
	private async getCurrentBrightness(displayName: string): Promise<number | undefined> {
		const cached = this.unlockRuns.get(displayName)?.target ?? this.brightnessCache.get(displayName);
		if (cached !== undefined) return cached;
		return this.syncBrightness(displayName);
	}

	/** Always does a live read from Lunar, rounds it, and updates the cache with the result. */
	private async syncBrightness(displayName: string): Promise<number | undefined> {
		const raw = await this.queryBrightness(displayName);
		if (raw === undefined) return undefined;

		const brightness = round10(raw);
		this.brightnessCache.set(displayName, brightness);
		return brightness;
	}

	private async queryBrightness(displayName: string, retrying = false): Promise<number | undefined> {
		try {
			const { stdout } = await execFileAsync(LUNAR_BIN, ["displays", displayName, "brightness"]);
			const match = stdout.match(/brightness:\s*(\d+)/i);
			return match ? Number(match[1]) : undefined;
		} catch (error) {
			if (!retrying) {
				await this.refreshDisplays();
				return this.queryBrightness(displayName, true);
			}
			streamDeck.logger.error(`Failed to read brightness for display "${displayName}"`, error);
			return undefined;
		}
	}

	private async setBrightness(displayName: string, value: number, retrying = false): Promise<void> {
		try {
			await execFileAsync(LUNAR_BIN, ["displays", displayName, "brightness", String(value)]);
		} catch (error) {
			if (!retrying) {
				await this.refreshDisplays();
				return this.setBrightness(displayName, value, true);
			}
			streamDeck.logger.error(`Failed to set brightness for display "${displayName}"`, error);
		}
	}

	/**
	 * Lunar's own display list can go stale after long uptime (it "forgets" displays that are
	 * still physically connected, causing every read/write for them to fail as if the display
	 * doesn't exist). `refresh-displays` makes Lunar rescan without restarting the app. Shared
	 * across concurrent callers so several dials failing at once trigger only one rescan.
	 */
	private async refreshDisplays(): Promise<void> {
		if (!this.refreshingDisplays) {
			this.refreshingDisplays = execFileAsync(LUNAR_BIN, ["refresh-displays"])
				.then(() => undefined)
				.catch((error) => {
					streamDeck.logger.error("Failed to refresh Lunar's display list", error);
				})
				.finally(() => {
					this.refreshingDisplays = undefined;
				});
		}
		return this.refreshingDisplays;
	}

	/**
	 * Queues a hardware write for a display without blocking the caller. If further writes come in
	 * before this one starts, only the latest target survives — a fast twist through several
	 * intermediate values ends up sending just the final one instead of replaying every step.
	 */
	private queueWrite(displayName: string, target: number): void {
		const state = this.getWriteState(displayName);
		state.pendingTarget = target;

		if (state.writing) return;
		state.drained = this.drainWrites(displayName, state);
	}

	private async drainWrites(displayName: string, state: WriteState): Promise<void> {
		state.writing = true;
		try {
			while (state.pendingTarget !== undefined) {
				const target = state.pendingTarget;
				state.pendingTarget = undefined;
				await this.setBrightness(displayName, target);
			}
		} finally {
			state.writing = false;
		}
	}

	private getWriteState(displayName: string): WriteState {
		let state = this.writeState.get(displayName);
		if (!state) {
			state = { pendingTarget: undefined, writing: false, drained: Promise.resolve() };
			this.writeState.set(displayName, state);
		}
		return state;
	}

	private getRotateState(actionId: string): RotateState {
		let state = this.rotateState.get(actionId);
		if (!state) {
			state = { pendingTicks: 0, busy: false };
			this.rotateState.set(actionId, state);
		}
		return state;
	}
}
