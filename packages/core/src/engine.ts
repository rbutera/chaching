import type { SessionActivity } from '@chaching/shared/types';
import { sessionActivity, hasSessionEvidence } from './history/wrapped';
// Framework-free ingestion engine. ONE cold scan per engine (not per request),
// then per-provider liveness: claude is tailed via fs.watch (recursive) + an
// mtime-poll fallback; codex + opencode are re-polled incrementally on an interval
// (mtime-gated, dedup makes overlap safe); cursor polls its Admin API. Maintains
// the Rollup and fans deltas out to subscribers. Both the SvelteKit server and the
// CLI consume this in-process.

import { existsSync, watch, type FSWatcher } from 'node:fs';
import { sep, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { PricingRefresh } from './pricing/refresh';
import { getPricingCatalog, installPricingCatalog, priceUsage } from './pricing/cost';
import { normalizeCatalog, mergeCatalogs, validateCatalog, type PricingCatalog } from '@chaching/shared/pricing/catalog';
import { hostname } from 'node:os';
import { Rollup } from './rollup/rollup';
import type { FrozenAgg, PublishDirtySnapshot } from './rollup/rollup';
import { DedupSet } from './ingest/dedup';
import { discoverFiles, resolveProjectsDirs } from './ingest/discover';
import { ingestRange, type FileState } from './watch/tail';
import { accountQuotaSnapshot, refreshAccountDiscovery } from './account-discovery';
import { loadConfig, type chachingConfig, type CursorProviderConfig } from './config';
import { expandPath, safeMtime } from './fs-utils';
import { isoDayUTC } from './ingest/parse';
import { HistoryStore } from './history/store';
import { ProviderStatus } from './provider-status';
import { readCodexRecords } from './providers/codex/local';
import { readPiRecords, type PiReadResult } from './providers/pi/local';
import { readOpenCodeSessions } from './providers/opencode/sqlite';
import {
	readTokenmaxxAggregates,
	readTokenmaxxAccounts,
	type TokenmaxxQuotaSnapshot
} from './providers/tokenmaxx/sqlite';
import { fetchCursorUsageRecords } from './providers/cursor/api';
import type { RollupDelta, RollupSnapshot, UsageRecord } from '@chaching/shared/types';
import { isConfigured, publishDiscoveredAccounts, localAccountMappings } from './sync/manager';
import { isPoolGlobalUsage, usageDedupKey } from './sync/record-key';
import { projectPolicyKey, projectPublishPolicy } from './sync/project-privacy';
import {
	PostgresSyncStore,
	cursorAccountScope,
	machineScope,
	type PeerDayAgg,
	type PeerHourAgg,
	type PeerSession,
	type PublishScope
} from './sync/store';
import type { SyncMapping } from '@chaching/shared/sync-types';
import {
	attachAccounts,
	buildAccountIndex,
	mergePooledSnapshot,
	peerContribution,
	type AccountIndex
} from './sync/overlay';

const MTIME_POLL_MS = 4000; // fallback poll cadence
const DELTA_DEBOUNCE_MS = 400; // coalesce bursts of file changes into one delta
// Codex/OpenCode re-poll cadence. These providers have no tail path (codex rewrites
// whole-turn snapshots, opencode is a SQLite db), so a long-running serve/TUI would
// otherwise show them frozen at cold-scan time forever. 15s keeps "live" honest
// without meaningful I/O: codex re-parses only mtime-fresh files, opencode re-reads
// only when the db (or its -wal) mtime moved.
const LOCAL_PROVIDER_POLL_MS = 15_000;
// Re-read margin for the codex incremental scan: mtime granularity + writes that
// land while a scan is in flight. Overlap is free (dedup), a miss is not.
const CODEX_RESCAN_MARGIN_MS = 60_000;
// Only the last ~48h of local hour buckets are published (the server prunes to 7d), which
// is more than enough to reconstruct any live 5h-cap window across machines.
const HOUR_PUBLISH_WINDOW_MS = 48 * 60 * 60 * 1000;
/**
 * A restart (or a one-shot `stats`) seeds the peer overlay from the local cache and reads only
 * rows changed since its watermark. A full re-read still happens at least this often, so a row a
 * peer deleted server-side (only possible by removing a machine) cannot linger forever.
 */
const PEER_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Random 0-15s jitter added to each wall-clock-aligned burst so all pool machines hit the
// SAME serverless wake window (aligned instant) while spreading their connects within it.
const SYNC_JITTER_MS = 15_000;
const PI_HISTORY_REVISION = 'pi-family-roots-v1';

type DeltaListener = (delta: RollupDelta) => void;

export interface EngineStats {
	coldScanMs: number;
	files: number;
	providerErrors: ReturnType<ProviderStatus['snapshot']>;
}

export interface Engine {
	ensureStarted(): Promise<void>;
	snapshot(): RollupSnapshot;
	subscribe(fn: DeltaListener): () => void;
	setCutover(ts: number | null): void;
	dispose(): void;
	/** dispose(), then wait until the sync pool's connections have closed. */
	shutdown(): Promise<void>;
	readonly stats: EngineStats;
}

class Ingestion {
	private rollup = new Rollup();
	private dedup = new DedupSet();
	private fileStates = new Map<string, FileState>(); // path -> {offset,...}
	private fileToProjectsDir = new Map<string, string>(); // path -> owning projects dir
	private projectsDirs: string[] = [];
	private watchers: FSWatcher[] = [];
	private mtimes = new Map<string, number>();
	private pollTimer: NodeJS.Timeout | null = null;
	private cursorTimer: NodeJS.Timeout | null = null;
	private localProviderTimer: NodeJS.Timeout | null = null;
	private syncTimer: NodeJS.Timeout | null = null;
	/** The sync pool's close, started by dispose() and awaited by shutdown(). */
	private syncClosing: Promise<void> = Promise.resolve();
	private localPollInFlight = false;
	private syncBurstInFlight = false;
	/** codex session files already counted in stats.filesScanned (re-polls don't re-count) */
	private codexSeenFiles = new Set<string>();
	/** incremental floor for the next codex re-poll (wall clock, NOT the `now` seam) */
	private codexScanSince = 0;
	/** pi (and omp) session files already counted in stats.filesScanned (re-polls don't re-count) */
	private piSeenFiles = new Set<string>();
	/** incremental floor for the next pi re-poll (wall clock, NOT the `now` seam) */
	private piScanSince = 0;
	/** cold Pi-family scan reused by the one-time history backfill and normal ingestion */
	private piInitialRead: PiReadResult | null = null;
	/** opencode source stamp (db + -wal mtime) at last ingest; re-ingest only on change */
	private opencodeSourceMtime = -1;
	private opencodeCounted = false;
	/** Tokenmaxx source stamp (db + -wal mtime) at last reconciliation. */
	private tokenmaxxSourceMtime = -1;
	private tokenmaxxQuota: TokenmaxxQuotaSnapshot | null = null;
	private deltaTimer: NodeJS.Timeout | null = null;
	private listeners = new Set<DeltaListener>();
	private ready: Promise<void> | null = null;
	private coldScanMs = 0;
	private pendingChanges = new Set<string>();
	private claudeEnv: NodeJS.ProcessEnv | null = null;
	private providerStatus = new ProviderStatus();
	private disposed = false;
	private historyStore: HistoryStore | null = null;
	private wrappedRecords = new Map<string, UsageRecord>();
	private readonly valuations = new Map<string, UsageRecord>();
	private pricingRefresh: PricingRefresh<PricingCatalog> | null = null;
	private pricingTimer: NodeJS.Timeout | null = null;
	private pricingMiss = false;
	private pricingInFlight: Promise<void> | null = null;
	/** Catalog the last correctPricing pass valued against; null forces the next pass. */
	private correctedCatalog: PricingCatalog | null = null;

	private initializePricing(cfg: chachingConfig): void {
		if (process.env.CHACHING_PRICING_REFRESH === '0') return;
		const bundled = getPricingCatalog();
		this.pricingRefresh = new PricingRefresh({
			dataDir: dirname(expandPath(cfg.history.dbPath)), normalizationVersion: 1,
			normalize: (source, payload, previous, revision) => {
				const next = normalizeCatalog(source, payload, revision, true);
				return previous ? mergeCatalogs(revision, previous, next) : next;
			},
			validate: validateCatalog,
			onCatalog: sources => {
				if (this.disposed) return;
				const catalogs = Object.values(sources);
				const revision = createHash('sha256').update(catalogs.map(c => c.revision).join(':')).digest('hex');
				installPricingCatalog(mergeCatalogs(revision, bundled, ...catalogs));
				this.correctPricing();
				this.emitSyncSnapshot();
			}
		});
		this.pricingRefresh.loadCached();
	}

	/**
	 * Never overlaps itself: the minute timer and every unpriced record ask for a refresh,
	 * and a pass that outlasts the interval must not stack another behind it. A skipped
	 * caller's miss stays in `pricingMiss` for the next tick.
	 */
	private refreshPricing(): Promise<void> {
		if (!this.pricingInFlight) this.pricingInFlight = this.runPricingRefresh().finally(() => { this.pricingInFlight = null; });
		return this.pricingInFlight;
	}

	private async runPricingRefresh(): Promise<void> {
		const exactMiss = this.pricingMiss || [...this.valuations.values()].some(record => record.valuation && record.valuation.kind !== 'exact');
		this.pricingMiss = false;
		try {
			await this.pricingRefresh?.refresh({ exactMiss });
			this.correctPricing();
		} catch (error) { this.providerStatus.recordError('pricing', error); }
	}

	/**
	 * Re-values retained non-exact records against the installed catalog. Valuation is a pure
	 * function of (record, catalog), so a pass only does work when the catalog object changed
	 * since the last pass or records arrived that were valued against another catalog
	 * (history load); otherwise it would repeat identical lookups every minute.
	 */
	private correctPricing(): void {
		if (this.disposed) return;
		const catalog = getPricingCatalog();
		if (catalog === this.correctedCatalog) return;
		const repairs: { before: UsageRecord; after: UsageRecord }[] = [];
		for (const before of this.valuations.values()) {
			if (!before.valuation || before.valuation.kind === 'exact' || before.reportedCost) continue;
			const valuation = this.valueRecord(before);
			if (valuation.kind !== 'exact') continue;
			repairs.push({ before, after: { ...before, valuation, cost: valuation.cost } });
		}
		this.historyStore?.correctValuations(repairs);
		for (const { before, after } of repairs) {
			this.valuations.set(usageDedupKey(after), after);
			this.captureWrappedRecord(after);
			this.rollup.correctValuation(before, after);
		}
		// Only a pass that persisted its repairs retires the catalog; a failed write retries.
		this.correctedCatalog = catalog;
		if (repairs.length) {
			this.emitSyncSnapshot();
			if (this.syncStore && this.resolvedConfig) void this.runSyncBurst(this.resolvedConfig);
		}
	}

	private valueRecord(record: UsageRecord) {
		return priceUsage({
			provider: record.billingProvider ?? (record.provider === 'claude' ? 'anthropic' : record.provider === 'codex' ? 'openai' : ''),
			model: record.model, tokens: record.tokens, cacheCreation1h: record.cacheCreation1h,
			cacheCreation5m: record.cacheCreation5m, promptTokens: record.promptTokens,
			tools: { webSearch: record.webSearchRequests, webFetch: record.webFetchRequests }
		});
	}

	private syncStore: PostgresSyncStore | null = null;
	/**
	 * Key of the project publish policy this machine's pooled rows were last reconciled to. Null
	 * until the first connect, so every process start re-checks once (SQL-filtered, idempotent),
	 * and a policy change seen mid-run rewrites the old rows before the next publish.
	 */
	private reconciledProjectPolicy: string | null = null;
	/**
	 * Set when the project policy changed mid-run and cleared only after a FULL publish succeeds,
	 * so a failed burst can't leave idle sessions under the old policy's project value.
	 */
	private projectRepublishPending = false;
	/**
	 * Cursor Admin API spend is an account-global fact. In pooled mode it feeds ONLY this
	 * publish-side rollup (never the local rollup), is published under the account scope, and
	 * is rendered — for every machine including the poller — from the peer overlay. That is
	 * how the machine that polls cursor avoids double-counting its own cursor spend.
	 */
	private cursorRollup: Rollup | null = null;
	/** Peer aggregate overlay, keyed by (sourceScope, grain). Replaced in place on republish. */
	private peerDay = new Map<string, PeerDayAgg>();
	private peerHour = new Map<string, PeerHourAgg>();
	private peerActivity = new Map<string, SessionActivity>();
	private peerSession = new Map<string, PeerSession>();
	/** Incremental peer read watermark: max `updated_at` (ISO) seen so far, null = read all. */
	private syncWatermark: string | null = null;
	/**
	 * Activity rows as last published by THIS process, keyed by (provider, sessionId). The
	 * activity ledger is rebuilt from history every burst, so without this every burst re-sent
	 * every session this machine ever had.
	 */
	private publishedActivity = new Map<string, string>();
	private syncMappings: readonly SyncMapping[] = [];
	private syncAccountIndex: AccountIndex = {
		byMachineProvider: new Map(),
		candidates: new Map(),
		ownMachineId: '',
		cursor: null
	};
	private syncMappingFingerprint = '[]';
	/** any read/parse failure during the cold scan makes a day potentially partial -> don't freeze. */
	private scanHadErrors = false;
	/** resolved config, captured in start() for the live (tail/poll) freeze path. */
	private resolvedConfig: chachingConfig | null = null;

	constructor(
		private config: chachingConfig | null,
		private watchEnabled: boolean,
		/** clock seam: epoch ms used to compute "today" (UTC). Defaults to wall clock. */
		private now: () => number = Date.now
	) {}

	/** Idempotent: kicks off the cold scan + watchers once. */
	ensureStarted(): Promise<void> {
		if (!this.ready) this.ready = this.start();
		return this.ready;
	}

	private async start(): Promise<void> {
		const t0 = Date.now();
		const cfg = this.config ?? (await refreshAccountDiscovery());
		this.resolvedConfig = cfg;
		this.initializePricing(cfg);
		if (!isConfigured(cfg.sync)) {
			this.syncAccountIndex = buildAccountIndex(localAccountMappings(cfg), cfg.sync.machineId ?? hostname());
		}
		this.rollup.setCutover(cfg.cutoverTs);

		// Local-first ALWAYS: seed the rollup with frozen past-day aggregates from local SQLite
		// and let the live scan freeze normally, whether or not sync is configured. Pooling adds
		// a peer OVERLAY on top; it never replaces the durable local store, so leaving a pool
		// loses nothing local. MUST happen before any rollup.add call so frozen days are skipped.
		await this.loadHistory(cfg);
		// Cursor Admin API spend is account-global; in pooled mode it feeds a publish-only
		// rollup (see the field doc), never the local rollup.
		if (isConfigured(cfg.sync)) {
			this.cursorRollup = new Rollup();
			this.cursorRollup.setCutover(cfg.cutoverTs);
		}

		const claudeEnv = {
			...process.env,
			CLAUDE_CONFIG_DIR: cfg.providers.claude.roots.map(expandPath).join(',')
		};
		this.claudeEnv = cfg.providers.claude.enabled ? claudeEnv : null;
		this.projectsDirs = cfg.providers.claude.enabled ? await resolveProjectsDirs(claudeEnv) : [];
		const files = cfg.providers.claude.enabled ? await discoverFiles(claudeEnv) : [];

		// cold scan: stream each file once to EOF, recording its offset.
		for (const f of files) {
			const projectsDir = this.owningProjectsDir(f.path);
			this.fileToProjectsDir.set(f.path, projectsDir);
			this.rollup.markFileScanned();
			try {
				const newOffset = await ingestRange(
					f.path,
					0,
					projectsDir,
					this.rollup,
					this.dedup,
					this.syncHooks()
				);
				this.fileStates.set(f.path, {
					offset: newOffset,
					project: f.project,
					isSidechain: f.isSidechain
				});
				const m = await safeMtime(f.path);
				if (m != null) this.mtimes.set(f.path, m);
			} catch {
				// skip unreadable file; keep scanning. But a missed file may make a past
				// day partial, so don't freeze this run (freeze on a later clean run).
				this.scanHadErrors = true;
			}
		}

		if (cfg.providers.codex.enabled) {
			await this.ingestCodex(expandPath(cfg.providers.codex.root));
		}

		if (cfg.providers.opencode.enabled) {
			await this.ingestOpenCode(expandPath(cfg.providers.opencode.dbPath));
		}

		if (cfg.providers.pi.enabled) {
			await this.ingestPi(cfg.providers.pi.roots.map(expandPath));
		}

		if (cfg.tokenmaxx.enabled) {
			await this.ingestTokenmaxx(expandPath(cfg.tokenmaxx.dbPath));
		}

		// Env-first: if the token is absent from config, fall back to the env var so
		// users who source the token from the environment don't have to store it in the file.
		const cursorToken =
			cfg.providers.cursor.adminApiToken || process.env.CURSOR_ADMIN_API_TOKEN || '';
		if (cfg.providers.cursor.enabled && cursorToken) {
			const cursorCfgWithToken = { ...cfg.providers.cursor, adminApiToken: cursorToken };
			await this.ingestCursor(cursorToken, cfg.providers.cursor.email);
			if (this.watchEnabled && !this.disposed) this.startCursorPolling(cursorCfgWithToken);
		}

		// Connect the pooled ledger AFTER the local scan so the first publish carries the full
		// local rollup. A connect failure records the sync error and degrades to local-only —
		// the local data is already loaded, so this is the local-first fallback (B1).
		await this.refreshPricing();
		// Disposed during the cold scan (e.g. SIGTERM at boot): don't open a pool nobody closes.
		if (this.disposed) return;
		if (isConfigured(cfg.sync)) await this.connectSync(cfg);

		// Freeze newly-complete past days (day < today, scanned, not already frozen). Runs in
		// pooled mode too; gated by localScanIsPartial() (LOCAL gaps only), so a clean local scan
		// still freezes even when PG was unreachable (C4), but a genuinely-partial local scan does
		// not lock in a partial copy.
		this.freezeNewDays(cfg);

		this.coldScanMs = Date.now() - t0;
		if (this.watchEnabled && !this.disposed) {
			this.pricingTimer = setInterval(() => void this.refreshPricing(), 60_000);
			this.pricingTimer.unref();
			this.startWatching();
			this.startLocalProviderPolling(cfg);
			this.startSyncScheduler(cfg);
		}
	}

	/**
	 * Connect the pooled ledger: publish the full local rollup, load the peer overlay, and
	 * build the read-time subscription index. On any failure record the sync error and degrade
	 * to local-only (the local rollup is already populated — local-first, B1). The recorded
	 * error keeps scanIsPartial() true so no partial freeze is locked in this run.
	 */
	private async connectSync(cfg: chachingConfig): Promise<void> {
		if (!isConfigured(cfg.sync)) return;
		const store = new PostgresSyncStore(cfg.sync.databaseUrl, cfg.sync.poolId, cfg.sync.machineId);
		try {
			await store.open();
			await store.heartbeat(cfg.sync.machineName, hostname());
			await publishDiscoveredAccounts(store, cfg);
			if (this.disposed) {
				// dispose() ran while we were connecting, so it could not close this store.
				await store.close();
				return;
			}
			this.syncStore = store;
			await this.refreshAccountIndex();
			// Rewrite rows published under an older project policy before publishing anything new.
			await this.applyProjectPolicy(cfg);
			// Full publish on connect: every local day/session (frozen history + live) plus the
			// last 48h of hour buckets and the account-scoped cursor spend. Idempotent LWW.
			const published = await this.publishLocal(true);
			// Read peers, including our own just-published account-scoped cursor rows, so this
			// snapshot already renders cursor from the overlay. With a valid local peer cache this
			// reads only rows changed since the cached watermark; otherwise everything.
			this.seedPeerFromCache(cfg);
			await this.loadPeer();
			// Clear only what this publish snapshotted, so a record added during the publish/load
			// awaits stays dirty for the next burst (C3).
			this.rollup.clearPublishDirty(published ?? undefined);
			this.providerStatus.clear('sync');
		} catch (error) {
			this.providerStatus.recordError('sync', error);
			void store.close().catch(() => {});
			this.syncStore = null;
		}
	}

	/**
	 * Point the store's publish boundary at the configured project policy and, when the policy
	 * differs from the one this machine's pooled rows were last reconciled to, rewrite those rows
	 * first so no earlier full path survives in the pool. Returns whether it reconciled.
	 */
	private async applyProjectPolicy(cfg: chachingConfig): Promise<boolean> {
		if (!this.syncStore) return false;
		const policy = projectPublishPolicy(cfg.sync);
		this.syncStore.setProjectPolicy(policy);
		const key = projectPolicyKey(policy);
		if (key === this.reconciledProjectPolicy) return false;
		await this.syncStore.reconcileProjectPrivacy(this.ownScope(), this.localActivity());
		this.reconciledProjectPolicy = key;
		return true;
	}

	private ownScope(): PublishScope {
		const machineId = this.resolvedConfig?.sync.machineId ?? '';
		return { sourceScope: machineScope(machineId), machineId };
	}

	private cursorScope(): PublishScope | null {
		const email = this.resolvedConfig?.providers.cursor.email?.trim();
		if (!email) return null;
		return { sourceScope: cursorAccountScope(email), machineId: null };
	}

	/**
	 * Publish this machine's aggregates to the ledger. `full` publishes every local day/session
	 * (pool join / cold start); otherwise only the publish-dirty delta since the last burst.
	 * Cursor spend publishes separately under the account scope. Callers clear publish-dirty
	 * ONLY after this resolves without throwing, so a failed burst self-heals by republishing.
	 */
	private async publishLocal(full: boolean): Promise<PublishDirtySnapshot | null> {
		if (!this.syncStore) return null;
		const now = this.now();
		const pricingGeneration = this.historyStore?.pendingPricingPublication() ?? null;
		full ||= pricingGeneration !== null;
		const hourFloor = pricingGeneration !== null ? 0 : now - HOUR_PUBLISH_WINDOW_MS;
		const scope = this.ownScope();
		// Snapshot the publish-dirty keys BEFORE any await and adjacent to materializing the
		// payload. On success the caller clears exactly these, so a record add()ed during the
		// awaited publishes stays dirty for the next burst rather than being silently wiped (C3).
		const published = this.rollup.publishDirtySnapshot();
		const today = isoDayUTC(now);
		const frozen = this.rollup.frozenDaySet();
		const localPartial = this.localScanIsPartial();
		// Stamp each published day with the publisher's per-day partial knowledge (C8): a strictly
		// past day is partial when the local scan was partial and the day isn't frozen; today (and
		// anything not strictly past) is inherently partial. Frozen past days stay authoritative.
		const markPartial = (aggs: readonly FrozenAgg[]): (FrozenAgg & { partial: boolean })[] =>
			aggs.map((a) => ({
				...a,
				partial: a.day < today ? localPartial && !frozen.has(a.day) : true
			}));
		const days = markPartial(full ? this.rollup.allDayAggregates() : this.rollup.dirtyDayAggregates());
		const hours = full
			? this.rollup.allHourAggregates(hourFloor)
			: this.rollup.dirtyHourAggregates(hourFloor);
		const sessions = full ? this.rollup.allSessionSummaries() : this.rollup.dirtySessionSummaries();
		const activity = this.changedActivity(this.localActivity(), full);
		await this.syncStore.publishDayAggregates(scope, days);
		await this.syncStore.publishHourAggregates(scope, hours);
		await this.syncStore.publishSessions(scope, sessions);
		await this.syncStore.publishSessionActivity(scope, activity);
		for (const row of activity) this.publishedActivity.set(activityKey(row), activityFingerprint(row));
		if (this.tokenmaxxQuota?.observedAt) {
			await this.syncStore.publishProviderQuota(
				'tokenmaxx',
				this.tokenmaxxQuota.observedAt,
				this.tokenmaxxQuota.accounts
			);
		}

		const cursorScope = this.cursorScope();
		if (this.cursorRollup && cursorScope) {
			// Cursor account rows are always republished in full: the set is small and every
			// machine may write them (LWW), so a per-machine dirty delta buys nothing. They are the
			// Admin API's authoritative 30-day window, so they publish as authoritative (partial=false).
			await this.syncStore.publishDayAggregates(cursorScope, this.cursorRollup.allDayAggregates());
			await this.syncStore.publishHourAggregates(
				cursorScope,
				this.cursorRollup.allHourAggregates(hourFloor)
			);
			await this.syncStore.publishSessions(cursorScope, this.cursorRollup.allSessionSummaries());
		}
		// Stamp last-published (distinct from the heartbeat's last-seen), so the roster can show a
		// truthful "last published" vs "last seen" (C10).
		await this.syncStore.markPublished();
		if (pricingGeneration !== null) this.historyStore?.acknowledgePricingPublication(pricingGeneration);
		return published;
	}

	/**
	 * Activity rows that differ from what this process last published. A full publish (connect,
	 * policy change, pricing republish) sends everything; the server-side upsert guard keeps
	 * unchanged rows' updated_at, so peers still re-read nothing.
	 */
	private changedActivity(rows: SessionActivity[], full: boolean): SessionActivity[] {
		if (full) return rows;
		return rows.filter(row => this.publishedActivity.get(activityKey(row)) !== activityFingerprint(row));
	}

	private peerCacheIdentity(cfg: chachingConfig): string {
		return createHash('sha256').update(['peer-cache-v1', cfg.sync.poolId, cfg.sync.machineId, cfg.sync.databaseUrl].join('\u0000')).digest('hex');
	}

	/**
	 * Seed the peer overlay from the local cache when it belongs to this pool identity and its
	 * last full read is recent, so the following loadPeer() is incremental. Any problem falls
	 * back to a full read: the cache is an optimisation, never a source of truth.
	 */
	private seedPeerFromCache(cfg: chachingConfig): void {
		if (!this.historyStore || this.syncWatermark !== null) return;
		try {
			const cached = this.historyStore.peerCache(this.peerCacheIdentity(cfg));
			if (!cached || this.now() - cached.fullAt > PEER_CACHE_MAX_AGE_MS || cached.fullAt > this.now() + 60_000) return;
			for (const { kind, key, row } of cached.rows) {
				const value = JSON.parse(row);
				if (kind === 'day') this.peerDay.set(key, value);
				else if (kind === 'hour') this.peerHour.set(key, value);
				else if (kind === 'session') this.peerSession.set(key, value);
				else if (kind === 'activity') this.peerActivity.set(key, value);
			}
			this.syncWatermark = cached.watermark;
		} catch {
			this.peerDay.clear(); this.peerHour.clear(); this.peerSession.clear(); this.peerActivity.clear();
			this.syncWatermark = null;
			try { this.historyStore.clearPeerCache(); } catch { /* next full read rewrites it */ }
		}
	}

	/** Incrementally read peer aggregates (updated_at >= watermark) into the overlay maps. */
	private async loadPeer(): Promise<void> {
		if (!this.syncStore) return;
		const fullRead = this.syncWatermark === null;
		const load = await this.syncStore.loadAggregates(this.syncWatermark);
		const cacheRows: { kind: string; key: string; row: string }[] = [];
		for (const agg of load.dayAggregates) {
			const key = `${agg.sourceScope}${agg.day}${agg.provider}${agg.model}`;
			this.peerDay.set(key, agg);
			cacheRows.push({ kind: 'day', key, row: JSON.stringify(agg) });
		}
		for (const agg of load.hourAggregates) {
			const key = `${agg.sourceScope}${agg.hourTs}${agg.provider}${agg.model}`;
			this.peerHour.set(key, agg);
			cacheRows.push({ kind: 'hour', key, row: JSON.stringify(agg) });
		}
		for (const session of load.sessions) {
			const key = `${session.sourceScope}${session.provider}${session.sessionId}`;
			this.peerSession.set(key, session);
			cacheRows.push({ kind: 'session', key, row: JSON.stringify(session) });
		}
		for (const row of load.activity ?? []) {
			const key = JSON.stringify([row.machineId, row.provider, row.sessionId]);
			this.peerActivity.set(key, row);
			cacheRows.push({ kind: 'activity', key, row: JSON.stringify(row) });
		}
		this.syncWatermark = load.watermark;
		// Bound the hour overlay: peers prune their own rows past 7d but their DELETEs are
		// invisible to us, so drop stale buckets locally too (blocks only span recent time).
		const hourFloor = this.now() - HOUR_PUBLISH_WINDOW_MS;
		const removed: { kind: string; key: string }[] = [];
		for (const [key, agg] of this.peerHour) {
			if (agg.hourTs < hourFloor) { this.peerHour.delete(key); removed.push({ kind: 'hour', key }); }
		}
		this.persistPeerCache(cacheRows, removed, fullRead);
	}

	private persistPeerCache(rows: { kind: string; key: string; row: string }[], remove: { kind: string; key: string }[], replace: boolean): void {
		const cfg = this.resolvedConfig;
		if (!this.historyStore || !cfg || !isConfigured(cfg.sync)) return;
		try {
			this.historyStore.writePeerCache(this.peerCacheIdentity(cfg), {
				rows, remove, watermark: this.syncWatermark, replace, now: this.now()
			});
		} catch {
			// A failed cache write only costs a fuller read next start; drop the cache so it can
			// never pair a newer watermark with older rows.
			try { this.historyStore.clearPeerCache(); } catch { /* ignore */ }
		}
	}

	/** Reload the pool mapping rows and rebuild the read-time subscription index + fingerprint. */
	private async refreshAccountIndex(): Promise<void> {
		if (!this.syncStore) return;
		this.syncMappings = await this.syncStore.allMappings();
		this.syncMappingFingerprint = await this.syncStore.mappingFingerprint();
		this.syncAccountIndex = buildAccountIndex(
			this.syncMappings,
			this.resolvedConfig?.sync.machineId ?? ''
		);
	}

	/** Open the history DB and seed the rollup with frozen aggregates + sessions. */
	private async loadHistory(cfg: chachingConfig): Promise<void> {
		if (!cfg.history.enabled) return;
		try {
			const store = new HistoryStore();
			store.open(expandPath(cfg.history.dbPath));
			this.historyStore = store;
			const frozen = store.frozenDays();
			await this.backfillPiFamilyHistory(store, frozen, cfg);
			this.rollup.setFrozenDays(frozen);
			const machineId = isConfigured(cfg.sync) ? cfg.sync.machineId : undefined;
			this.rollup.loadAggregates(store.loadAggregates().map(row => ({ ...row, machineId })), store.loadSessions().map(row => ({ ...row, machineId })));
			const records = store.loadValuations().map(record => ({ ...record, machineId }));
			this.rollup.restoreFrozenValuations(records.filter(record => frozen.has(record.day)));
			for (const record of records) {
				this.valuations.set(usageDedupKey(record), record);
				this.captureWrappedRecord(record);
				this.dedup.add(usageDedupKey(record));
				if (!frozen.has(record.day)) this.rollup.add(record);
			}
			// Retained valuations came from an earlier process's catalog, so re-check them all.
			this.correctedCatalog = null;
			this.correctPricing();
		} catch (error) {
			this.providerStatus.recordError('history', error);
			if (this.historyStore) {
				this.historyStore.close();
				this.historyStore = null;
			}
		}
	}

	private async backfillPiFamilyHistory(
		store: HistoryStore,
		frozen: ReadonlySet<string>,
		cfg: chachingConfig
	): Promise<void> {
		if (!cfg.providers.pi.enabled || store.hasRevision(PI_HISTORY_REVISION)) return;
		const roots = cfg.providers.pi.roots.map(expandPath);
		const ompRoot = expandPath('~/.omp/agent/sessions');
		if (!roots.includes(ompRoot) || !existsSync(ompRoot)) return;

		const result = await readPiRecords(roots);
		this.piInitialRead = result;
		if (result.errors.length > 0) return;

		const backfill = new Rollup();
		const keys = new Set<string>();
		for (const record of result.records) {
			if (!frozen.has(record.day) || keys.has(record.key)) continue;
			keys.add(record.key);
			backfill.add(record);
		}
		const { aggregates, sessions } = backfill.freezeCandidates(frozen);
		store.backfillProviderHistory(PI_HISTORY_REVISION, 'pi', aggregates, sessions);
	}

	/**
	 * The freeze-gating partial signal: true when THIS scan had an unreadable file or any
	 * provider ingest error, so a past day may be incomplete and must NOT be frozen yet.
	 * The SINGLE source of "partial" — shared by `freezeNewDays()` (what is safe to finalize)
	 * and the coverage path (what to mark `partial`), so the two can never drift (design D2).
	 */
	private scanIsPartial(): boolean {
		if (this.scanHadErrors) return true;
		for (const msg of Object.values(this.providerStatus.snapshot())) {
			if (msg) return true; // a provider failed to ingest -> a day may be partial
		}
		return false;
	}

	/**
	 * LOCAL scan completeness only — the same signal as scanIsPartial() but EXCLUDING the `sync`
	 * (PostgreSQL) provider. Gates local SQLite freezing (C4): a pooled PG outage must not
	 * suppress freezing of local days, or a sustained outage past Claude's ~30-day log pruning
	 * would lose those days permanently. The pooled coverage/partial display still uses
	 * scanIsPartial() (which counts a sync error), so only the freeze decision changes.
	 */
	private localScanIsPartial(): boolean {
		if (this.scanHadErrors) return true;
		for (const [provider, msg] of Object.entries(this.providerStatus.snapshot())) {
			if (provider === 'sync') continue; // a PG outage is not a LOCAL scan gap
			if (msg) return true;
		}
		return false;
	}

	/** Freeze each past day (day < today UTC) that was scanned and is not yet frozen. */
	private freezeNewDays(cfg: chachingConfig): void {
		if (!cfg.history.enabled || !this.historyStore) return;
		// A partial LOCAL scan (unreadable file, local provider error) may leave a past day
		// incomplete. Freezing it would lock in the partial copy forever, so skip freezing this
		// run and let a later clean run capture the complete day. A sync/PG error does NOT gate
		// this (C4) — local freezing must keep running through a pooled outage.
		if (this.localScanIsPartial()) return;
		const today = isoDayUTC(this.now());
		const frozen = this.rollup.frozenDaySet();
		const newDays = new Set<string>();
		for (const day of this.rollup.scannedDays()) {
			if (day < today && !frozen.has(day)) newDays.add(day);
		}
		if (newDays.size === 0) return;
		try {
			const { aggregates, sessions } = this.rollup.freezeCandidates(newDays);
			this.historyStore.freezeDays(newDays, aggregates, sessions);
			// Mark them frozen in-memory too, so a subsequent live tail for these days is skipped.
			this.rollup.setFrozenDays(newDays);
			// The pool still holds rows published while these days were running (partial=true), and
			// a burst sends only dirty rows, so queue the finished days once to publish them complete.
			this.rollup.markDaysPublishDirty(newDays);
		} catch (error) {
			this.providerStatus.recordError('history', error);
		}
	}

	private async ingestCodex(root: string, modifiedSince?: number): Promise<void> {
		try {
			// Wall clock on purpose: mtimes are wall-clock facts, so the incremental
			// floor must not run through the `now` seam tests fake for "today".
			const scanStart = Date.now();
			const result = await readCodexRecords(root, { modifiedSince });
			for (const file of result.files) {
				if (this.codexSeenFiles.has(file)) continue;
				this.codexSeenFiles.add(file);
				this.rollup.markFileScanned();
			}
			this.addProviderRecords(result.records);
			this.codexScanSince = scanStart - CODEX_RESCAN_MARGIN_MS;
			const [firstError] = result.errors;
			if (firstError) this.providerStatus.recordMessage('codex', firstError);
			else this.providerStatus.clear('codex');
		} catch (error) {
			this.providerStatus.recordError('codex', error);
			return;
		}
	}

	private async ingestPi(roots: readonly string[], modifiedSince?: number): Promise<void> {
		try {
			// Wall clock on purpose (same rationale as codex): the incremental floor is
			// an mtime fact and must not run through the `now` seam tests fake for "today".
			const scanStart = Date.now();
			const result =
				modifiedSince === undefined && this.piInitialRead
					? this.piInitialRead
					: await readPiRecords(roots, { modifiedSince });
			this.piInitialRead = null;
			for (const file of result.files) {
				if (this.piSeenFiles.has(file)) continue;
				this.piSeenFiles.add(file);
				this.rollup.markFileScanned();
			}
			this.addProviderRecords(result.records);
			this.piScanSince = scanStart - CODEX_RESCAN_MARGIN_MS;
			const [firstError] = result.errors;
			if (firstError) this.providerStatus.recordMessage('pi', firstError);
			else this.providerStatus.clear('pi');
		} catch (error) {
			this.providerStatus.recordError('pi', error);
			return;
		}
	}

	private async ingestOpenCode(dbPath: string): Promise<void> {
		// A missing db means OpenCode is not installed here, not a failed scan (same as tokenmaxx).
		if (!existsSync(dbPath)) {
			this.providerStatus.clear('opencode');
			return;
		}
		try {
			// Stamp BEFORE reading: a write that lands mid-read moves the mtime past
			// this stamp, so the next poll re-ingests it (dedup absorbs the overlap).
			const stamp = await this.opencodeSourceStamp(dbPath);
			if (!this.opencodeCounted) {
				this.rollup.markFileScanned();
				this.opencodeCounted = true;
			}
			const records = await readOpenCodeSessions(dbPath);
			this.addProviderRecords(records);
			this.opencodeSourceMtime = stamp;
			this.providerStatus.clear('opencode');
		} catch (error) {
			this.providerStatus.recordError('opencode', error);
			return;
		}
	}

	private async ingestTokenmaxx(dbPath: string): Promise<void> {
		try {
			const stamp = await this.sqliteSourceStamp(dbPath);
			const machineId = this.resolvedConfig && isConfigured(this.resolvedConfig.sync)
				? this.resolvedConfig.sync.machineId ?? undefined
				: undefined;
			const correctedProviders = new Set<string>();
			for (const aggregate of readTokenmaxxAggregates(dbPath)) {
				if (this.rollup.reconcileTokenmaxx(aggregate, machineId)) {
					correctedProviders.add(aggregate.provider);
				}
			}
			const current = await loadConfig();
			const accountConfig = expandPath(current.tokenmaxx.dbPath) === dbPath ? await refreshAccountDiscovery() : this.resolvedConfig ?? current;
			this.tokenmaxxQuota = accountQuotaSnapshot(accountConfig, readTokenmaxxAccounts(dbPath, accountConfig.sync.poolId || undefined));
			if (this.historyStore && correctedProviders.size > 0) {
				const frozen = this.rollup.frozenDaySet();
				const { aggregates, sessions } = this.rollup.freezeCandidates(frozen);
				for (const provider of correctedProviders) {
					this.historyStore.reconcileProviderHistory(provider, aggregates, sessions);
				}
			}
			this.tokenmaxxSourceMtime = stamp;
			this.providerStatus.clear('tokenmaxx');
		} catch (error) {
			this.providerStatus.recordError('tokenmaxx', error);
		}
	}

	/** Latest mtime across the OpenCode db and its WAL (WAL writes may not touch the db file). */
	private async sqliteSourceStamp(dbPath: string): Promise<number> {
		let latest = -1;
		for (const p of [dbPath, `${dbPath}-wal`]) {
			const m = await safeMtime(p);
			if (m != null && m > latest) latest = m;
		}
		return latest;
	}

	private async opencodeSourceStamp(dbPath: string): Promise<number> {
		return this.sqliteSourceStamp(dbPath);
	}

	private async ingestCursor(adminApiToken: string, email: string | null): Promise<void> {
		try {
			const endDate = Date.now();
			const startDate = endDate - 30 * 24 * 60 * 60 * 1000;
			const records = await fetchCursorUsageRecords({
				adminApiToken,
				startDate,
				endDate,
				email: email ?? undefined,
				pageSize: 100
			});
			if (this.cursorRollup) {
				// Pooled: the Admin API returns a COMPLETE rolling 30-day window on every poll, so
				// REBUILD the account-scoped rollup from this snapshot rather than add()ing into the
				// existing one — re-adding re-counts every event each poll and inflates the published
				// account totals monotonically (C1). The rebuild replaces the old rollup atomically;
				// publishLocal always republishes cursor rows in full, so this stays coherent.
				const fresh = new Rollup();
				fresh.setCutover(this.resolvedConfig?.cutoverTs ?? null);
				const localRecords: UsageRecord[] = [];
				for (const raw of records) {
					if (isPoolGlobalUsage(raw)) fresh.add(raw);
					else localRecords.push(raw); // non-account cursor rows (none from the Admin API) stay local
				}
				this.cursorRollup = fresh;
				if (localRecords.length > 0) this.addProviderRecords(localRecords);
			} else {
				// Solo mode: cursor spend feeds the local rollup, where per-poll dedup prevents re-count.
				this.addProviderRecords(records);
			}
			this.providerStatus.clear('cursor');
		} catch (error) {
			this.providerStatus.recordError('cursor', error);
			return;
		}
	}

	private addProviderRecords(records: readonly UsageRecord[]): void {
		for (const raw of records) {
			// Cursor Admin API spend is account-global. In pooled mode (cursorRollup non-null) it
			// feeds ONLY the publish-side cursor rollup — never the local rollup or its dedup — so
			// the poller renders it (like every peer) from the account-scoped overlay, no double-count.
			if (this.cursorRollup && isPoolGlobalUsage(raw)) {
				this.cursorRollup.add(raw);
				continue;
			}
			const rec = this.prepareLocalRecord(raw);
			if (!this.dedup.add(usageDedupKey(rec))) {
				this.rollup.addDuplicate();
				continue;
			}
			this.rollup.add(rec);
		}
	}

	/** Stamp this machine's id onto a local record when pooled; subscription is a read-time join. */
	private prepareLocalRecord(record: UsageRecord): UsageRecord {
		const cfg = this.resolvedConfig;
		const stamped = cfg && isConfigured(cfg.sync) ? { ...record, machineId: cfg.sync.machineId } : record;
		const existing = this.valuations.get(usageDedupKey(stamped));
		if (existing) return this.captureWrappedRecord(existing);
		// Legacy frozen history has no proven record identities or eligibility.
		if (this.rollup.isFrozenDay(record.day) || record.key.startsWith('__nokey__:')) return this.captureWrappedRecord(stamped);
		const valuation = stamped.reportedCost ? undefined : this.valueRecord(stamped);
		const valued = valuation ? { ...stamped, valuation, cost: valuation.cost } : stamped;
		this.historyStore?.retainValuation(valued);
		this.valuations.set(usageDedupKey(valued), valued);
		if (valuation && valuation.kind !== 'exact') {
			this.pricingMiss = true;
			// During the cold scan the miss waits for start()'s own refresh: a download raced
			// against the scan can miss its timeout and then sit out the 30-minute cooldown.
			if (this.pricingTimer) void this.refreshPricing();
		}
		return this.captureWrappedRecord(valued);
	}

	private captureWrappedRecord(record: UsageRecord): UsageRecord {
		if (!hasSessionEvidence(record)) return record;
		if (this.historyStore) this.historyStore.retainWrappedEvidence(record);
		else this.wrappedRecords.set(JSON.stringify([record.provider, record.key]), record);
		return record;
	}

	private localActivity(): SessionActivity[] {
		const machineId = this.resolvedConfig?.sync.machineId ?? hostname();
		const rows = this.historyStore ? this.historyStore.loadWrappedEvidence() : [...sessionActivity(this.wrappedRecords.values())].map(([key, activity]) => {
			const [provider, sessionId]: string[] = JSON.parse(key);
			return { provider, sessionId, activity };
		});
		return rows.map(row => ({ ...row, machineId }));
	}

	private syncHooks() {
		return { prepare: (record: UsageRecord) => this.prepareLocalRecord(record) };
	}

	/**
	 * Liveness for the cold-scan-only local providers (codex sessions, opencode db).
	 * Unlike claude there is no line-tail path — codex rewrites whole-turn snapshot
	 * lines and opencode is a SQLite db — so a long-running serve/TUI re-polls them:
	 * codex re-parses only mtime-fresh session files (dedup absorbs overlap),
	 * opencode re-reads only when the db/-wal mtime moved.
	 */
	private startLocalProviderPolling(cfg: chachingConfig): void {
		if (this.localProviderTimer) return;
		if (
			!cfg.providers.codex.enabled &&
			!cfg.providers.opencode.enabled &&
			!cfg.providers.pi.enabled &&
			!cfg.tokenmaxx.enabled
		)
			return;
		this.localProviderTimer = setInterval(
			() => void this.pollLocalProviders(cfg),
			LOCAL_PROVIDER_POLL_MS
		);
		if (this.localProviderTimer.unref) this.localProviderTimer.unref();
	}

	private async pollLocalProviders(cfg: chachingConfig): Promise<void> {
		if (this.disposed || this.localPollInFlight) return;
		this.localPollInFlight = true;
		try {
			if (cfg.providers.codex.enabled) {
				await this.ingestCodex(expandPath(cfg.providers.codex.root), this.codexScanSince);
			}
			if (cfg.providers.pi.enabled) {
				await this.ingestPi(cfg.providers.pi.roots.map(expandPath), this.piScanSince);
			}
			if (cfg.providers.opencode.enabled) {
				const dbPath = expandPath(cfg.providers.opencode.dbPath);
				const stamp = await this.opencodeSourceStamp(dbPath);
				if (stamp > this.opencodeSourceMtime) await this.ingestOpenCode(dbPath);
			}
			if (cfg.tokenmaxx.enabled) {
				const dbPath = expandPath(cfg.tokenmaxx.dbPath);
				const stamp = await this.sqliteSourceStamp(dbPath);
				if (stamp > this.tokenmaxxSourceMtime) await this.ingestTokenmaxx(dbPath);
			}
			if (this.disposed) return;
			this.maybeFreezeLive();
			this.emitLocalChange();
		} finally {
			this.localPollInFlight = false;
		}
	}

	/**
	 * Schedule sync bursts on wall-clock-aligned instants: epoch-grid multiples of
	 * `intervalMinutes` (hour-aligned for divisors of 60, e.g. :00/:15/:30/:45 for 15) plus a
	 * 0-15s jitter. Every pool machine fires in the SAME narrow window, so PostgreSQL wakes,
	 * absorbs the burst, and scales back to zero between windows. Self-scheduling setTimeout
	 * (not setInterval) so the next fire is re-aligned to the grid after each burst.
	 */
	private startSyncScheduler(cfg: chachingConfig): void {
		// Start whenever sync is CONFIGURED, even if syncStore is null because the boot connect
		// failed: each burst re-attempts connectSync, so a transient PG outage at boot recovers
		// without a process restart (C5).
		if (this.syncTimer || !isConfigured(cfg.sync)) return;
		const intervalMs = Math.max(1, cfg.sync.intervalMinutes) * 60_000;
		const scheduleNext = () => {
			if (this.disposed) return;
			const now = Date.now();
			const nextAligned = Math.ceil((now + 1) / intervalMs) * intervalMs;
			const delay = nextAligned - now + Math.floor(Math.random() * SYNC_JITTER_MS);
			this.syncTimer = setTimeout(() => {
				void this.runSyncBurst(cfg).finally(scheduleNext);
			}, delay);
			if (this.syncTimer.unref) this.syncTimer.unref();
		};
		scheduleNext();
	}

	/**
	 * One sync burst: publish this machine's dirty day/hour/session aggregates (+ cursor
	 * account rows), heartbeat, read peer deltas incrementally, and check the mapping
	 * fingerprint. `sync` status is cleared ONLY when the whole burst succeeds; any failure
	 * records the error and leaves publish-dirty intact so the next burst republishes
	 * (self-healing — the dirty set is derived from the local rollup, no outbox to lose).
	 */
	private async runSyncBurst(cfg: chachingConfig): Promise<void> {
		if (this.disposed || !isConfigured(cfg.sync)) return;
		// A hung PG must not pile up overlapping bursts (mirrors localPollInFlight).
		if (this.syncBurstInFlight) return;
		this.syncBurstInFlight = true;
		try {
			// A transient PG outage at boot leaves syncStore null but the scheduler still runs
			// (C5). Try to (re)connect first; connectSync on success does the full publish + peer
			// load itself, so emit and return — don't double-publish this cycle.
			const current = this.config ? cfg : await loadConfig();
			if (!isConfigured(current.sync) || current.sync.poolId !== cfg.sync.poolId ||
				current.sync.databaseUrl !== cfg.sync.databaseUrl || current.sync.machineId !== cfg.sync.machineId) return;
			if (!this.syncStore) {
				// Reconnect with the CURRENT config, so a privacy change made while the pool was down
				// governs the very first publish.
				await this.connectSync(current);
				if (!this.syncStore) return; // still down; connectSync recorded the error
				if (!this.disposed) this.emitSyncSnapshot();
				return;
			}
			await publishDiscoveredAccounts(this.syncStore, current);
			// A policy change republishes everything, so idle sessions this machine still has get their
			// real (re-redacted) project back rather than keeping the old policy's value.
			if (await this.applyProjectPolicy(current)) this.projectRepublishPending = true;
			const full = this.projectRepublishPending;
			const published = await this.publishLocal(full);
			if (full) this.projectRepublishPending = false;
			// Clear only what was published; keys dirtied during the awaits survive to next burst (C3).
			this.rollup.clearPublishDirty(published ?? undefined);
			if (this.cursorRollup) this.cursorRollup.clearPublishDirty();
			await this.syncStore.heartbeat(cfg.sync.machineName, hostname());
			const fingerprint = await this.syncStore.mappingFingerprint();
			const mappingChanged = fingerprint !== this.syncMappingFingerprint;
			if (mappingChanged) await this.refreshAccountIndex();
			await this.loadPeer();
			this.providerStatus.clear('sync');
			// A merged replace after every burst: local live changes since the last emit and any
			// peer/mapping change all land at once, and the client's totals stay pool-correct.
			if (this.disposed) return;
			this.emitSyncSnapshot();
		} catch (error) {
			this.providerStatus.recordError('sync', error);
		} finally {
			this.syncBurstInFlight = false;
		}
	}

	/**
	 * Build the pooled snapshot: LOCAL rollup snapshot merged with the PEER overlay
	 * contribution, then a read-time subscription join. Own rows come only from the local
	 * rollup; peer + account-scoped cursor rows come only from the overlay — disjoint, so the
	 * merge never double-counts.
	 */
	private buildSyncSnapshot(): RollupSnapshot {
		const now = this.now();
		const today = isoDayUTC(now);
		const local = this.rollup.snapshot(now, this.coverageInput());
		const peer = peerContribution(
			this.peerDay.values(),
			[...this.peerHour.values()],
			this.peerSession.values(),
			now
		);
		// Days any peer flagged partial (its local scan was incomplete). The overlay renders these
		// `partial`, not `frozen`, so a peer's undercount is never shown as authoritative (C8).
		const peerPartialDays = new Set<string>();
		for (const agg of this.peerDay.values()) {
			if (agg.partial) peerPartialDays.add(agg.day);
		}
		const merged = mergePooledSnapshot(local, peer, today, peerPartialDays);
		merged.activity = [...this.localActivity(), ...this.peerActivity.values()];
		return { ...attachAccounts(merged, this.syncAccountIndex), poolId: this.resolvedConfig?.sync.poolId ?? undefined, pricing: getPricingCatalog() };
	}

	private emitSyncSnapshot(): void {
		if (this.listeners.size === 0) return;
		const replacement = this.buildSyncSnapshot();
		const delta: RollupDelta = { ...replacement, replace: replacement };
		for (const fn of this.listeners) fn(delta);
	}

	/**
	 * Fan a change to subscribers. Pooled mode ships a full merged `replace` (local + peer
	 * totals must agree); solo mode drains an incremental delta from the local rollup.
	 */
	private emitLocalChange(): void {
		if (this.disposed) return;
		if (this.syncStore) {
			if (this.rollup.hasDirty()) {
				this.rollup.clearDirty();
				this.emitSyncSnapshot();
			}
			return;
		}
		if (this.rollup.hasDirty()) {
			const delta = this.rollup.drainDelta(this.now(), this.coverageInput());
			if (delta) {
				const attributed = attachAccounts(delta, this.syncAccountIndex);
				for (const fn of this.listeners) fn(attributed);
			}
		}
	}

	private startCursorPolling(cfg: CursorProviderConfig): void {
		if (this.cursorTimer || !cfg.adminApiToken) return;
		this.cursorTimer = setInterval(() => void this.pollCursor(cfg), cfg.pollSeconds * 1000);
		if (this.cursorTimer.unref) this.cursorTimer.unref();
	}

	private async pollCursor(cfg: CursorProviderConfig): Promise<void> {
		if (this.disposed) return;
		await this.ingestCursor(cfg.adminApiToken, cfg.email);
		if (this.disposed) return;
		this.maybeFreezeLive();
		// Pooled: cursor spend went to the publish-only cursorRollup, so the local rollup is not
		// dirty here and this is a no-op — cursor renders on the next burst. Solo: it emits.
		this.emitLocalChange();
	}

	private owningProjectsDir(filePath: string): string {
		for (const dir of this.projectsDirs) {
			if (filePath.startsWith(dir + sep)) return dir;
		}
		return this.projectsDirs[0] ?? '';
	}

	private startWatching(): void {
		// Recursive fs.watch on each projects dir. macOS supports recursive natively.
		for (const dir of this.projectsDirs) {
			try {
				const w = watch(dir, { recursive: true }, (_event, filename) => {
					if (!filename) return;
					const name = filename.toString();
					if (!name.endsWith('.jsonl')) return;
					const full = name.startsWith(dir) ? name : `${dir}${sep}${name}`;
					this.fileToProjectsDir.set(full, dir);
					this.queueChange(full);
				});
				this.watchers.push(w);
			} catch {
				// recursive watch unavailable on this volume -> rely on mtime poll
			}
		}
		// mtime-poll fallback (also catches anything fs.watch misses on network FS)
		this.pollTimer = setInterval(() => void this.pollMtimes(), MTIME_POLL_MS);
		if (this.pollTimer.unref) this.pollTimer.unref();
	}

	private queueChange(full: string): void {
		if (this.disposed) return;
		this.pendingChanges.add(full);
		if (this.deltaTimer) return;
		this.deltaTimer = setTimeout(() => void this.flushChanges(), DELTA_DEBOUNCE_MS);
		if (this.deltaTimer.unref) this.deltaTimer.unref();
	}

	private async flushChanges(): Promise<void> {
		this.deltaTimer = null;
		if (this.disposed) return;
		const paths = [...this.pendingChanges];
		this.pendingChanges.clear();

		for (const full of paths) {
			await this.tailFile(full);
		}

		if (this.disposed) return;
		// A long-running process can cross UTC midnight: yesterday becomes a complete past
		// day mid-run. Freeze it now so it persists even if logs are pruned before restart.
		// Freezing runs in pooled mode too (local-first); scanIsPartial() still gates it.
		this.maybeFreezeLive();
		this.emitLocalChange();
	}

	/** Freeze any past day that just completed (used by the live tail/poll paths). */
	private maybeFreezeLive(): void {
		if (this.disposed || !this.resolvedConfig) return;
		this.freezeNewDays(this.resolvedConfig);
	}

	private async tailFile(full: string): Promise<void> {
		const projectsDir = this.fileToProjectsDir.get(full) ?? this.owningProjectsDir(full);
		const state = this.fileStates.get(full);
		const startOffset = state?.offset ?? 0;
		if (!state) this.rollup.markFileScanned();
		try {
			const newOffset = await ingestRange(
				full,
				startOffset,
				projectsDir,
				this.rollup,
				this.dedup,
				this.syncHooks()
			);
			const existing = this.fileStates.get(full);
			this.fileStates.set(full, {
				offset: newOffset,
				project: existing?.project ?? 'unknown',
				isSidechain: existing?.isSidechain ?? full.includes(`${sep}subagents${sep}`)
			});
			const m = await safeMtime(full);
			if (m != null) this.mtimes.set(full, m);
		} catch {
			// ignore unreadable/vanished file
		}
	}

	private async pollMtimes(): Promise<void> {
		// Re-discover so brand-new files are picked up even if fs.watch missed them.
		let changed = false;
		try {
			if (this.disposed || !this.claudeEnv) return;
			const files = await discoverFiles(this.claudeEnv);
			for (const f of files) {
				const m = await safeMtime(f.path);
				if (m == null) continue;
				const prev = this.mtimes.get(f.path);
				if (prev === undefined || m > prev) {
					this.fileToProjectsDir.set(f.path, this.owningProjectsDir(f.path));
					this.pendingChanges.add(f.path);
					changed = true;
				}
			}
		} catch {
			// ignore
		}
		if (changed && !this.deltaTimer) {
			this.deltaTimer = setTimeout(() => void this.flushChanges(), DELTA_DEBOUNCE_MS);
			if (this.deltaTimer.unref) this.deltaTimer.unref();
		}
	}

	subscribe(fn: DeltaListener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/**
	 * The per-day coverage classification facts the rollup can't see (design D2): the
	 * canonical "today", this run's freeze-gating partial signal, and whether history (and
	 * so freezing) is enabled. Shared by the snapshot and every delta so the live dashboard's
	 * provenance stays correct after a delta (today flips missing->partial on its first row;
	 * a day frozen by maybeFreezeLive() flips partial->frozen).
	 */
	private coverageInput() {
		return {
			today: isoDayUTC(this.now()),
			scanPartial: this.scanIsPartial(),
			// History-disabled degrade rule (design D-risk): with no freeze, nothing is ever
			// `frozen`/`zero`, so a scanned past day with spend must NOT read `missing`. The
			// rollup treats available scanned data as authoritative-equivalent for display.
			historyEnabled: this.resolvedConfig?.history.enabled ?? false
		};
	}

	snapshot(): RollupSnapshot {
		if (this.syncStore) return this.buildSyncSnapshot();
		const snapshot = this.rollup.snapshot(this.now(), this.coverageInput());
		snapshot.activity = this.localActivity();
		return { ...attachAccounts(snapshot, this.syncAccountIndex), pricing: getPricingCatalog() };
	}

	setCutover(ts: number | null): void {
		this.rollup.setCutover(ts);
		this.cursorRollup?.setCutover(ts);
		if (this.resolvedConfig) this.resolvedConfig = { ...this.resolvedConfig, cutoverTs: ts };
		const replacement = this.snapshot();
		for (const fn of this.listeners) fn({ ...replacement, replace: replacement });
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.pricingRefresh?.dispose();
		if (this.pricingTimer) clearInterval(this.pricingTimer);
		for (const w of this.watchers) {
			try {
				w.close();
			} catch {
				// already closed
			}
		}
		this.watchers = [];
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		if (this.cursorTimer) {
			clearInterval(this.cursorTimer);
			this.cursorTimer = null;
		}
		if (this.localProviderTimer) {
			clearInterval(this.localProviderTimer);
			this.localProviderTimer = null;
		}
		if (this.syncTimer) {
			// syncTimer is a self-scheduling setTimeout (the wall-clock-aligned scheduler).
			clearTimeout(this.syncTimer);
			this.syncTimer = null;
		}
		if (this.deltaTimer) {
			clearTimeout(this.deltaTimer);
			this.deltaTimer = null;
		}
		if (this.historyStore) {
			this.historyStore.close();
			this.historyStore = null;
		}
		if (this.syncStore) {
			this.syncClosing = this.syncStore.close().catch(() => {});
			this.syncStore = null;
		}
		this.listeners.clear();
	}

	async shutdown(): Promise<void> {
		this.dispose();
		await this.syncClosing;
	}

	get stats(): EngineStats {
		return {
			coldScanMs: this.coldScanMs,
			files: this.fileStates.size,
			providerErrors: this.providerStatus.snapshot()
		};
	}
}

/** Create a live engine: cold scan + watchers/polling, fans deltas to subscribers. */
export function createEngine(config?: chachingConfig | null, now?: () => number): Engine {
	return new Ingestion(config ?? null, true, now ?? Date.now);
}

/** One cold scan, resolve a snapshot, dispose all resources (no watchers/timers left). */
export async function runOnce(
	config?: chachingConfig | null,
	now?: () => number
): Promise<RollupSnapshot> {
	const engine = new Ingestion(config ?? null, false, now ?? Date.now);
	try {
		await engine.ensureStarted();
		return engine.snapshot();
	} finally {
		engine.dispose();
	}
}

function activityKey(row: SessionActivity): string {
	return JSON.stringify([row.provider, row.sessionId]);
}

function activityFingerprint(row: SessionActivity): string {
	return JSON.stringify(row.activity);
}
