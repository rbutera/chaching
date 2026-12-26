import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import type { FrozenAgg, HourAgg } from '../rollup/rollup';
import type { SessionSummary } from '@chaching/shared/types';
import { PostgresSyncStore, cursorAccountScope, machineScope, type PublishScope } from './store';

// Integration tests run only when a disposable PostgreSQL is provided. Every test uses a fresh
// random poolId so parallel runs against ONE shared database stay row-isolated (no global DDL).
const databaseUrl = process.env.CHACHING_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

function dayAgg(day: string, over: Partial<FrozenAgg> = {}): FrozenAgg {
	return {
		day,
		provider: 'codex',
		model: 'gpt-5.6-sol',
		tokens: { input: 100, output: 20, cacheCreation: 0, cacheRead: 40 },
		requests: 1,
		cost: 0.5,
		costUnknownRequests: 0,
		cacheCreation1h: 0,
		cacheCreation5m: 0,
		webSearchRequests: 0,
		webFetchRequests: 0,
		...over
	};
}

function hourAgg(hourTs: number, over: Partial<HourAgg> = {}): HourAgg {
	return {
		hourTs,
		provider: 'codex',
		model: 'gpt-5.6-sol',
		tokens: { input: 10, output: 2, cacheCreation: 0, cacheRead: 0 },
		requests: 1,
		cost: 0.1,
		costUnknownRequests: 0,
		...over
	};
}

function session(provider: string, sessionId: string): SessionSummary {
	return {
		sessionId,
		provider,
		project: 'project',
		firstTs: Date.parse('2026-07-16T10:00:00Z'),
		lastTs: Date.parse('2026-07-16T11:00:00Z'),
		tokens: { input: 10, output: 2, cacheCreation: 0, cacheRead: 0 },
		requests: 1,
		cost: 0.1,
		costUnknownRequests: 0,
		models: ['gpt-5.6-sol']
	};
}

function scopeFor(machineId: string): PublishScope {
	return { sourceScope: machineScope(machineId), machineId };
}

async function pooledPair(): Promise<{
	poolId: string;
	a: string;
	b: string;
	storeA: PostgresSyncStore;
	storeB: PostgresSyncStore;
}> {
	const poolId = randomUUID();
	const a = randomUUID();
	const b = randomUUID();
	const storeA = new PostgresSyncStore(databaseUrl!);
	const storeB = new PostgresSyncStore(databaseUrl!);
	await storeA.createPool({ poolId, poolName: 'agg pool', machineId: a, machineName: 'kinto', hostname: 'kinto' });
	await storeB.joinPool({ poolId, machineId: b, machineName: 'nimbus', hostname: 'nimbus' });
	return { poolId, a, b, storeA, storeB };
}

suite('PostgresSyncStore aggregate ledger', () => {
	it('an identical republish keeps updated_at, so a peer re-downloads nothing (egress guard)', { timeout: 30_000 }, async () => {
		const { a, storeA, storeB } = await pooledPair();
		const hourTs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
		const activity = { provider: 'claude', sessionId: 's-egress', activity: [
			{ day: '2026-07-16', project: '/work/project', requests: 2, cost: 1, costUnknownRequests: 0 }
		] };
		const publishAll = async (cost: number) => {
			await storeA.publishDayAggregates(scopeFor(a), [dayAgg('2026-07-16', { cost })]);
			await storeA.publishHourAggregates(scopeFor(a), [hourAgg(hourTs, { cost })]);
			await storeA.publishSessions(scopeFor(a), [{ ...session('claude', 's-egress'), cost }]);
			await storeA.publishSessionActivity(scopeFor(a), [activity]);
		};
		try {
			await publishAll(1);
			const first = await storeB.loadAggregates(null);
			expect(first.dayAggregates).toHaveLength(1);
			expect(first.hourAggregates).toHaveLength(1);
			expect(first.sessions).toHaveLength(1);
			expect(first.activity).toHaveLength(1);
			// Step past the lookback margin so an unchanged row would be visible ONLY if re-stamped.
			const pool = new Pool({ connectionString: databaseUrl });
			try {
				for (const table of ['machine_day_agg', 'machine_hour_agg', 'machine_session_agg', 'machine_session_activity']) {
					await pool.query(`UPDATE chaching_sync.${table} SET updated_at = now() - interval '1 hour' WHERE source_scope = $1`, [machineScope(a)]);
				}
			} finally { await pool.end(); }
			const watermark = new Date(Date.now() - 1000).toISOString();
			await publishAll(1);
			const idle = await storeB.loadAggregates(watermark);
			expect(idle.dayAggregates).toEqual([]);
			expect(idle.hourAggregates).toEqual([]);
			expect(idle.sessions).toEqual([]);
			expect(idle.activity ?? []).toEqual([]);
			// A real change still surfaces (the guard must never hide a changed row).
			await publishAll(2);
			const changed = await storeB.loadAggregates(watermark);
			expect(changed.dayAggregates).toHaveLength(1);
			expect(changed.hourAggregates).toHaveLength(1);
			expect(changed.sessions).toHaveLength(1);
			expect(changed.dayAggregates[0].cost).toBe(2);
		} finally { await storeA.close(); await storeB.close(); }
	});

	it('retains daily activity through repeated and partial publication without own-machine duplication', { timeout: 30_000 }, async () => {
		const { a, storeA, storeB } = await pooledPair();
		try {
			const complete = { provider: 'cursor', sessionId: 'local-bridge', activity: [
				{ day: '2025-12-31', project: '/work/project', requests: 3, cost: 10, costUnknownRequests: 0 },
				{ day: '2026-01-02', project: '/work/project', requests: 2, cost: 5, costUnknownRequests: 0 }
			] };
			await storeA.publishSessionActivity(scopeFor(a), [complete]);
			await storeA.publishSessionActivity(scopeFor(a), [complete]);
			await storeA.publishSessionActivity(scopeFor(a), [{ ...complete, activity: [{ ...complete.activity[1], requests: 1, cost: 1 }] }]);
			const peer = await storeB.loadAggregates(null);
			expect(peer.activity).toEqual([{ ...complete, machineId: a }]);
			expect((await storeA.loadAggregates(null)).activity).toEqual([]);
			expect(peer.sessions).toEqual([]);
		} finally { await storeA.close(); await storeB.close(); }
	});

	it('loads peer machine day aggregates and excludes own rows, incrementally', { timeout: 30_000 }, async () => {
		const { a, b, storeA, storeB } = await pooledPair();
		try {
			await storeA.publishDayAggregates(scopeFor(a), [dayAgg('2026-07-15', { cost: 1 })]);
			await storeB.publishDayAggregates(scopeFor(b), [dayAgg('2026-07-15', { cost: 2 })]);

			const first = await storeA.loadAggregates(null);
			// A sees only B's row (own machine:<a> scope excluded), stamped with B's machineId.
			expect(first.dayAggregates).toHaveLength(1);
			expect(first.dayAggregates[0]).toMatchObject({ machineId: b, day: '2026-07-15', cost: 2 });
			expect(first.watermark).toBeTruthy();

			// Incremental: a later B publish for a new day surfaces on the next read.
			await storeB.publishDayAggregates(scopeFor(b), [dayAgg('2026-07-16', { cost: 3 })]);
			const next = await storeA.loadAggregates(first.watermark);
			expect(next.dayAggregates.some((d) => d.day === '2026-07-16' && d.cost === 3)).toBe(true);
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});

	it('single-counts account-scoped cursor rows written by every machine (LWW)', { timeout: 30_000 }, async () => {
		const { storeA, storeB } = await pooledPair();
		const cursorScope: PublishScope = { sourceScope: cursorAccountScope('Shared@Example.com'), machineId: null };
		try {
			const agg = dayAgg('2026-07-14', { provider: 'cursor', model: 'claude-opus-4-8', cost: 0.9 });
			await storeA.publishDayAggregates(cursorScope, [agg]);
			await storeB.publishDayAggregates(cursorScope, [agg]);

			const load = await storeA.loadAggregates(null);
			const cursorRows = load.dayAggregates.filter((d) => d.sourceScope.startsWith('cursor-account:'));
			// Both machines wrote the SAME account-scoped key -> exactly one surviving row.
			expect(cursorRows).toHaveLength(1);
			expect(cursorRows[0].machineId).toBeUndefined();
			expect(cursorRows[0].cost).toBeCloseTo(0.9);
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});

	it('full-replacement upsert: republishing a key replaces it, never accumulates', { timeout: 30_000 }, async () => {
		const { a, storeA, storeB } = await pooledPair();
		try {
			await storeA.publishDayAggregates(scopeFor(a), [dayAgg('2026-07-13', { requests: 1, cost: 0.5 })]);
			await storeA.publishDayAggregates(scopeFor(a), [dayAgg('2026-07-13', { requests: 5, cost: 2.5 })]);
			const load = await storeB.loadAggregates(null);
			const rows = load.dayAggregates.filter((d) => d.day === '2026-07-13' && d.machineId === a);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ requests: 5, cost: 2.5 });
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});

	it('publishes sessions and prunes hour rows older than the retention window', { timeout: 30_000 }, async () => {
		const { a, storeA, storeB } = await pooledPair();
		try {
			// C7: the retention cutoff is computed SERVER-SIDE from now() (no client timestamp is
			// passed), so anchor the buckets to the real clock. A forward-skewed client can no
			// longer influence which rows are deleted.
			const now = Date.now();
			const recent = Math.floor((now - 3_600_000) / 3_600_000) * 3_600_000;
			const stale = Math.floor((now - 8 * 24 * 3_600_000) / 3_600_000) * 3_600_000;
			await storeA.publishHourAggregates(scopeFor(a), [hourAgg(recent), hourAgg(stale)]);
			await storeA.publishSessions(scopeFor(a), [session('codex', 'sess-1')]);

			const load = await storeB.loadAggregates(null);
			const hours = load.hourAggregates.filter((h) => h.machineId === a);
			// The 8-day-old bucket was inserted then immediately pruned (server clock); only the
			// recent one remains.
			expect(hours.map((h) => h.hourTs)).toEqual([recent]);
			expect(load.sessions.some((s) => s.sessionId === 'sess-1' && s.machineId === a)).toBe(true);
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});

	it('C8 — round-trips the per-day partial flag', { timeout: 30_000 }, async () => {
		const { a, storeA, storeB } = await pooledPair();
		try {
			await storeA.publishDayAggregates(scopeFor(a), [
				{ ...dayAgg('2026-07-12'), partial: true },
				{ ...dayAgg('2026-07-11'), partial: false }
			]);
			const load = await storeB.loadAggregates(null);
			const partialRow = load.dayAggregates.find((d) => d.day === '2026-07-12' && d.machineId === a);
			const cleanRow = load.dayAggregates.find((d) => d.day === '2026-07-11' && d.machineId === a);
			expect(partialRow?.partial).toBe(true);
			expect(cleanRow?.partial).toBe(false);
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});

	it('C10 — markPublished stamps last_published_at, distinct from the heartbeat last_seen', { timeout: 30_000 }, async () => {
		const { a, storeA, storeB } = await pooledPair();
		try {
			const before = await storeA.status();
			expect(before.machines.find((m) => m.id === a)?.lastPublishedAt ?? null).toBeNull();

			await storeA.markPublished();

			const after = await storeA.status();
			const machine = after.machines.find((m) => m.id === a);
			expect(machine?.lastPublishedAt).toBeTruthy();
			expect(machine?.lastSeenAt).toBeTruthy();
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});

	it('round-trips sanitized provider quota status by machine', { timeout: 30_000 }, async () => {
		const { a, storeA, storeB } = await pooledPair();
		try {
			await storeA.publishProviderQuota('tokenmaxx', '2026-08-13T23:00:00Z', [{
				label: 'Claude account 1',
				provider: 'claude',
				plan: 'default_claude_max_20x',
				hardLimitReached: false,
				windows: [{ id: 'weekly_all', label: '7 day · all models', usedPercent: 91, resetAt: '2026-08-15T04:00:00Z' }]
			}]);
			const status = await storeB.status();
			expect(status.providerQuotas).toEqual([expect.objectContaining({
				machineId: a,
				source: 'tokenmaxx',
				accounts: [expect.objectContaining({ label: 'Claude account 1' })]
			})]);
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});

	it('clients opening a brand-new database at the same time all succeed', { timeout: 30_000 }, async () => {
		// Own database: the race exists only while chaching_sync does not exist yet.
		const databaseName = `chaching_first_open_${randomUUID().replaceAll('-', '')}`;
		const admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE DATABASE ${databaseName}`);
		const target = new URL(databaseUrl!);
		target.pathname = `/${databaseName}`;
		const db = new Pool({ connectionString: target.href });
		const stores = Array.from({ length: 3 }, () => new PostgresSyncStore(target.href));
		try {
			// Hold the migration lock until every client has seen "no schema" and queued behind it,
			// so all but the first recheck the version right after another client migrated.
			const gate = await db.connect();
			let opens: Promise<PromiseSettledResult<void>[]>;
			try {
				await gate.query('BEGIN');
				await gate.query(`SELECT pg_advisory_xact_lock(hashtextextended('chaching-sync-schema-v2', 0))`);
				opens = Promise.allSettled(stores.map(store => store.open()));
				await expect.poll(async () => (await db.query(
					`SELECT count(*)::int AS n FROM pg_locks
					 WHERE locktype = 'advisory' AND NOT granted
					   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
				)).rows[0].n, { timeout: 10_000 }).toBe(stores.length);
			} finally {
				await gate.query('ROLLBACK');
				gate.release();
			}
			const failures = (await opens).flatMap(result => result.status === 'rejected' ? [String(result.reason)] : []);
			expect(failures).toEqual([]);
			expect((await db.query('SELECT version FROM chaching_sync.schema_version')).rows).toEqual([{ version: 6 }]);
		} finally {
			await Promise.all(stores.map(store => store.close()));
			await db.end();
			await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
			await admin.end();
		}
	});

	it('C9 — records schema_version and a fresh open succeeds via the version fast-path', { timeout: 30_000 }, async () => {
		const store1 = new PostgresSyncStore(databaseUrl!, randomUUID(), randomUUID());
		const store2 = new PostgresSyncStore(databaseUrl!, randomUUID(), randomUUID());
		const probe = new Pool({ connectionString: databaseUrl! });
		try {
			await store1.open(); // migrates (or no-ops) and records the version row
			const first = await probe.query(
				`SELECT version FROM chaching_sync.schema_version WHERE id = 1`
			);
			expect(first.rowCount).toBe(1);
			expect(Number(first.rows[0].version)).toBe(6);

			// A second, independent store opens against the already-migrated schema without error:
			// the fast-path SELECT sees the current version and skips the DDL + advisory lock.
			await store2.open();
			const second = await probe.query(
				`SELECT count(*)::int AS n FROM chaching_sync.schema_version`
			);
			expect(second.rows[0].n).toBe(1); // still exactly one version row
		} finally {
			await store1.close();
			await store2.close();
			await probe.end();
		}
	});

	it('maps accounts as pool rows with no stored per-record attribution', { timeout: 30_000 }, async () => {
		const { a, b, storeA, storeB } = await pooledPair();
		const accountId = randomUUID();
		try {
			await storeA.addAccount({
				id: accountId,
				provider: 'claude',
				name: 'Work Claude',
				account: 'work@example.com',
				tier: 'max-20x',
				monthlyUsd: 200
			});
			await storeA.mapAccount(a, 'claude', accountId);
			await storeA.mapAccount(b, 'claude', accountId);
			const before = await storeA.mappingFingerprint();
			const mappings = await storeA.allMappings();
			expect(mappings.filter((m) => m.accountId === accountId)).toHaveLength(2);

			// Clearing a mapping is a plain upsert; the fingerprint changes (remap is retroactive
			// at read time), and there are no usage rows to sweep.
			await storeA.mapAccount(a, 'claude', null);
			expect(await storeA.mappingFingerprint()).not.toBe(before);
			const cleared = (await storeA.allMappings()).find((m) => m.machineId === a && m.provider === 'claude');
			expect(cleared).toBeUndefined();
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});
});

suite('retained monetary peer publication', () => {
	it('replaces corrected day and session components under their existing owner', async () => {
		const {a, storeA, storeB} = await pooledPair();
		const monetary = {input:1,output:2,cacheCreation:3,cacheRead:4,tools:0,cacheReadUncached:9};
		try {
			await storeA.publishDayAggregates(scopeFor(a), [dayAgg('2026-09-10', {cost:10,monetary})]);
			await storeA.publishSessions(scopeFor(a), [{...session('codex','priced'), cost:10, monetary}]);
			const initial = await storeB.loadAggregates(null);
			expect(initial.dayAggregates[0].monetary).toEqual(monetary);
			expect(initial.sessions[0].monetary).toEqual(monetary);
			const corrected = {...monetary, input:0.5};
			await storeA.publishDayAggregates(scopeFor(a), [dayAgg('2026-09-10', {cost:9.5,monetary:corrected})]);
			await storeA.publishSessions(scopeFor(a), [{...session('codex','priced'), cost:9.5, monetary:corrected}]);
			const after = await storeB.loadAggregates(initial.watermark);
			expect(after.dayAggregates).toHaveLength(1);
			expect(after.dayAggregates[0]).toMatchObject({cost:9.5,monetary:corrected,tokens:initial.dayAggregates[0].tokens});
			expect(after.sessions[0]).toMatchObject({cost:9.5,monetary:corrected});
		} finally {await storeA.close();await storeB.close();}
	});
});

suite('sync project privacy', () => {
	const live = '/home/coder/conveo/reel-port';
	const pruned = '/home/coder/conveo/old-feature';
	const activityFor = (sessionId: string, project: string, requests: number) => ({
		provider: 'claude', sessionId,
		activity: [{ day: '2026-11-07', project, requests, cost: requests, costUnknownRequests: 0 }]
	});

	async function ownRowsText(poolId: string, machineId: string): Promise<string> {
		const pg = new Pool({ connectionString: databaseUrl });
		try {
			const sessions = await pg.query(`SELECT payload::text AS t FROM chaching_sync.machine_session_agg WHERE pool_id = $1 AND machine_id = $2`, [poolId, machineId]);
			const activity = await pg.query(`SELECT payload::text AS t FROM chaching_sync.machine_session_activity WHERE pool_id = $1 AND machine_id = $2`, [poolId, machineId]);
			return [...sessions.rows, ...activity.rows].map(row => String(row.t)).join('\n');
		} finally { await pg.end(); }
	}

	it('re-publishes rows already published with full paths under the new label, once, without double counting', { timeout: 30_000 }, async () => {
		const { poolId, a, storeA, storeB } = await pooledPair();
		try {
			// Published before the setting existed: full local paths, including a session whose
			// local logs have since been pruned (so no later publish would ever touch it).
			await storeA.publishSessions(scopeFor(a), [{ ...session('claude', 'live'), project: live }, { ...session('claude', 'pruned'), project: pruned }]);
			await storeA.publishSessionActivity(scopeFor(a), [activityFor('live', live, 3), activityFor('pruned', pruned, 2)]);
			expect(await ownRowsText(poolId, a)).toContain(live);

			storeA.setProjectPolicy({ mode: 'label', label: 'Conveo' });
			const localNow = [activityFor('live', live, 3)];
			expect(await storeA.reconcileProjectPrivacy(scopeFor(a), localNow)).toEqual({ sessions: 2, activity: 2 });
			// The next burst republishes the live session through the redacting boundary.
			await storeA.publishSessions(scopeFor(a), [{ ...session('claude', 'live'), project: live }]);
			await storeA.publishSessionActivity(scopeFor(a), localNow);
			expect(await storeA.reconcileProjectPrivacy(scopeFor(a), localNow)).toEqual({ sessions: 0, activity: 0 });

			const rows = await ownRowsText(poolId, a);
			expect(rows).not.toContain('/home/coder');
			const peer = await storeB.loadAggregates(null);
			expect(peer.sessions.map(s => s.project)).toEqual(['Conveo', 'Conveo']);
			expect(peer.activity?.map(row => row.activity)).toEqual(expect.arrayContaining([
				[{ day: '2026-11-07', project: 'Conveo', requests: 3, cost: 3, costUnknownRequests: 0 }],
				[{ day: '2026-11-07', project: 'Conveo', requests: 2, cost: 2, costUnknownRequests: 0 }]
			]));

			// Switching back to full restores paths the machine still has, without counting the
			// relabelled requests twice; the pruned session keeps its label. A second run is a no-op.
			storeA.setProjectPolicy({ mode: 'full' });
			expect(await storeA.reconcileProjectPrivacy(scopeFor(a), localNow)).toEqual({ sessions: 0, activity: 2 });
			expect(await storeA.reconcileProjectPrivacy(scopeFor(a), localNow)).toEqual({ sessions: 0, activity: 0 });
			await storeA.publishSessionActivity(scopeFor(a), localNow);
			const restored = (await storeB.loadAggregates(null)).activity ?? [];
			expect(restored.find(row => row.sessionId === 'live')?.activity).toEqual(activityFor('live', live, 3).activity);
			expect(restored.find(row => row.sessionId === 'pruned')?.activity[0].project).toBe('Conveo');
		} finally { await storeA.close(); await storeB.close(); }
	});

	it('repairs a row an older full-path publisher merged into after the switch', { timeout: 30_000 }, async () => {
		const { poolId, a, storeA, storeB } = await pooledPair();
		const older = new PostgresSyncStore(databaseUrl!, poolId, a); // same machine, still on full
		const secret = '/home/coder/conveo/secret';
		try {
			await storeA.publishSessionActivity(scopeFor(a), [activityFor('s', secret, 3)]);
			storeA.setProjectPolicy({ mode: 'hidden' });
			await storeA.reconcileProjectPrivacy(scopeFor(a), [activityFor('s', secret, 3)]);
			await older.publishSessionActivity(scopeFor(a), [activityFor('s', secret, 3)]);
			await storeA.publishSessionActivity(scopeFor(a), [activityFor('s', secret, 3)]);
			expect(await ownRowsText(poolId, a)).toContain(secret);

			expect(await storeA.reconcileProjectPrivacy(scopeFor(a), [activityFor('s', secret, 3)])).toEqual({ sessions: 0, activity: 1 });
			expect(await ownRowsText(poolId, a)).not.toContain(secret);
			expect((await storeB.loadAggregates(null)).activity?.[0].activity).toEqual([
				{ day: '2026-11-07', project: '(hidden)', requests: 3, cost: 3, costUnknownRequests: 0 }
			]);
		} finally { await older.close(); await storeA.close(); await storeB.close(); }
	});
});
