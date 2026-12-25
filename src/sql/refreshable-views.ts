import { AsyncLocalStorage } from 'node:async_hooks';
import { describeError, errorText } from '../error-classification.js';
import { ClickHouseError } from '../error-definitions.js';
import { normalizeAddressValue } from '../storage/address-types.js';
import type { StoredMaterializedView } from '../storage/merge-tree.js';
import type { ColumnValue } from '../storage/types.js';
import type { ViewRefresh } from '../storage/view-refresh.js';
import { currentQuery, type QueryControl } from './query-control.js';
import { addInterval, currentSlot, nextSlot, randomShift, refreshSetting } from './refresh-schedule.js';

export type RefreshableView = StoredMaterializedView & { readonly refresh: ViewRefresh; readonly uuid: string };

export interface RefreshHost {
  /** All views with a REFRESH clause. */
  views(): Promise<readonly RefreshableView[]>;
  /** Runs the query of a view and stores its rows. */
  refresh(view: RefreshableView, onStart: (query: QueryControl) => void): Promise<void>;
}

interface Run {
  readonly startedAt: number;
  /** The slot of EVERY that the run belongs to, unless SYSTEM REFRESH VIEW has started it. */
  readonly slot?: number;
  query?: QueryControl;
  cancelled: boolean;
  done: Promise<void>;
}

/** What the server knows about one view. As in ClickHouse, it is not stored: every view is refreshed after a start of the server. */
interface Task {
  view: RefreshableView;
  /** The slot or the end of the last refresh, in milliseconds. */
  last: number;
  /** When the last successful refresh was done, for the views that depend on this one. */
  succeeded?: number;
  /** The first time after the last refresh at which all dependencies had been refreshed. Later refreshes of them do not change it. */
  ready?: number;
  shift?: { readonly for: number; readonly milliseconds: number };
  disabled: boolean;
  requested: boolean;
  retries: number;
  retryAt?: number;
  retrySlot?: number;
  run?: Run;
  lastQuery?: QueryControl;
  exception: string;
  lastSuccessTime?: number;
  lastSuccessDuration?: number;
  lastRefreshTime?: number;
  /** The time that SYSTEM TEST VIEW has set. */
  fakeTime?: number;
}

type State = 'Scheduled' | 'Due' | 'WaitingForDependencies' | 'MissingDependencies';

const MAX_RUNNING = 8;
const LONGEST_TIMER = 3_600_000;
const POLL_CANCELLED = 100;

const wholeSeconds = (milliseconds: number) => Math.floor(milliseconds / 1000) * 1000;
const seconds = (milliseconds: number | undefined) => milliseconds === undefined ? null : Math.floor(milliseconds / 1000);

const REPLACEABLE = /^(?!Replicated)\w*MergeTree$|^(?:Memory|Log|TinyLog|StripeLog|Join|Set|Null)$/;

/** Checks that a new view can replace the rows of the table that it names in its TO clause. */
export function checkRefreshTarget(view: StoredMaterializedView, engine: string, others: readonly RefreshableView[]): void {
  if (view.refresh === undefined || view.refresh.append === true) return;
  const { targetDatabase, targetTable } = view;
  if (engine === 'ReplicatedMergeTree') {
    throw new ClickHouseError('BAD_ARGUMENTS', 'A refreshable materialized view without APPEND cannot replace a replicated table');
  }
  if (!REPLACEABLE.test(engine)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `A refreshable materialized view without APPEND cannot replace a table with the engine ${engine}`);
  }
  const other = others.find((candidate) => candidate.refresh.append !== true && !candidate.ownsTarget &&
    candidate.targetDatabase === targetDatabase && candidate.targetTable === targetTable && !(candidate.database === view.database && candidate.name === view.name));
  if (other !== undefined) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Table ${targetDatabase}.${targetTable} is already a target of another refreshable ` +
      `materialized view: ${other.database}.${other.name}.`);
  }
}

/** Runs the queries of refreshable materialized views at their times. */
export class RefreshableViews {
  private readonly tasks = new Map<string, Task>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private running = 0;
  private synced: Promise<void> = Promise.resolve();
  private readonly waiting = new Set<() => void>();
  /** Refreshes must not see the user and the settings of the statement that has scheduled them. */
  private readonly outside: <Result>(action: () => Result) => Result = AsyncLocalStorage.snapshot();

  constructor(private readonly host: RefreshHost) {}

  get isEmpty(): boolean { return this.tasks.size === 0; }

  /**
   * Compares the known views with the stored ones after a statement that may have changed them. The view `empty` has been created
   * without a first refresh.
   */
  async sync(empty?: { readonly database: string; readonly name: string }): Promise<void> {
    const next = this.synced.then(() => this.outside(() => this.readViews(empty)));
    this.synced = next.catch(() => undefined);
    return next;
  }

  private async readViews(empty: { readonly database: string; readonly name: string } | undefined): Promise<void> {
    if (this.closed) return;
    const views = new Map((await this.host.views()).map((view) => [view.uuid, view]));
    for (const [uuid, task] of this.tasks) {
      if (views.has(uuid)) continue;
      this.tasks.delete(uuid);
      cancelRun(task);
    }
    for (const [uuid, view] of views) {
      const task = this.tasks.get(uuid);
      if (task === undefined) {
        const now = Date.now();
        const isEmpty = empty?.database === view.database && empty.name === view.name;
        const last = !isEmpty ? 0 : view.refresh.kind === 'EVERY' ? currentSlot(view.refresh, now) : now;
        this.tasks.set(uuid, { view, last, disabled: false, requested: false, retries: 0, exception: '' });
        continue;
      }
      const isMoved = task.view.database !== view.database || task.view.name !== view.name;
      if (JSON.stringify(task.view.refresh) !== JSON.stringify(view.refresh)) {
        delete task.shift;
        delete task.ready;
      }
      task.view = view;
      if (isMoved && task.run !== undefined && !task.run.cancelled) {
        cancelRun(task);
        task.requested = true;
      }
    }
    this.advance();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    const runs = [...this.tasks.values()].flatMap((task) => task.run ?? []);
    for (const task of this.tasks.values()) cancelRun(task);
    this.notify();
    await Promise.all(runs.map((run) => run.done));
  }

  private find(database: string, name: string): Task | undefined {
    for (const task of this.tasks.values()) if (task.view.database === database && task.view.name === name) return task;
    return undefined;
  }

  private existing(database: string, name: string): Task {
    const task = this.find(database, name);
    if (task === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `Refreshable view ${database}.${name} doesn't exist.`);
    return task;
  }

  refresh(database: string, name: string): void {
    const task = this.existing(database, name);
    if (task.run === undefined) task.requested = true;
    this.advance();
  }

  cancel(database: string, name: string): void {
    const task = this.existing(database, name);
    if (task.retryAt !== undefined) this.finish(task, task.retrySlot, this.now(task));
    cancelRun(task);
    this.advance();
  }

  /** Lets a view refresh again or stops it. `cancel` also ends a refresh that is running. */
  setEnabled(database: string, name: string, enabled: boolean, cancel: boolean): void {
    const task = this.find(database, name);
    if (task === undefined) return;
    task.disabled = !enabled;
    if (cancel) cancelRun(task);
    this.advance();
  }

  setFakeTime(database: string, name: string, time: number | undefined): void {
    const task = this.existing(database, name);
    if (time === undefined) delete task.fakeTime;
    else task.fakeTime = time;
    this.advance();
  }

  names(): readonly { readonly database: string; readonly name: string }[] {
    return [...this.tasks.values()].map(({ view: { database, name } }) => ({ database, name }));
  }

  /** Waits until a refresh that runs or is due has ended, with all its retries. */
  async wait(database: string, name: string): Promise<void> {
    const task = this.existing(database, name);
    while (!this.closed && this.tasks.get(task.view.uuid) === task && (task.run !== undefined ||
      !task.disabled && (task.requested || task.retryAt !== undefined || this.plan(task).state === 'Due'))) {
      if (currentQuery().isCancelled) throw new ClickHouseError('QUERY_WAS_CANCELLED', 'Query was cancelled');
      await this.changed();
    }
    if (this.tasks.get(task.view.uuid) !== task) this.existing(database, name);
    if (task.exception !== '') throw new ClickHouseError('REFRESH_FAILED', `Refresh failed: ${task.exception}`);
  }

  private changed(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, POLL_CANCELLED);
      this.waiting.add(done);
    });
  }

  private notify(): void {
    for (const done of [...this.waiting]) done();
  }

  private now(task: Task): number {
    return task.fakeTime ?? Date.now();
  }

  private shifted(task: Task, time: number): number {
    if (task.shift?.for !== time) task.shift = { for: time, milliseconds: randomShift(task.view.refresh) };
    return Math.max(time + task.shift.milliseconds, task.last);
  }

  /** The time of the next refresh, if it is known. */
  private nextTime(task: Task): number | undefined {
    const { refresh } = task.view;
    if (refresh.kind === 'EVERY') return this.shifted(task, nextSlot(refresh, task.last));
    if (refresh.dependsOn === undefined) return this.shifted(task, addInterval(wholeSeconds(task.last), refresh.period));
    const dependencies = refresh.dependsOn.map(({ database, name }) => this.find(database, name));
    if (dependencies.includes(undefined)) return undefined;
    if (task.ready === undefined) {
      const done = dependencies.map((other) => other!.succeeded ?? 0);
      if (done.some((time) => time <= task.last)) return undefined;
      task.ready = Math.max(...done);
    }
    return this.shifted(task, addInterval(wholeSeconds(task.ready), refresh.period));
  }

  private plan(task: Task): { readonly state: State; readonly at?: number } {
    const { refresh } = task.view;
    const at = this.nextTime(task);
    const dependencies = (refresh.dependsOn ?? []).map(({ database, name }) => this.find(database, name));
    const time = at === undefined ? {} : { at };
    if (dependencies.includes(undefined)) return { state: 'MissingDependencies', ...time };
    if (at === undefined) return { state: 'WaitingForDependencies' };
    if (this.now(task) < at) return { state: 'Scheduled', at };
    if (refresh.kind !== 'EVERY') return { state: 'Due', at };
    const slot = nextSlot(refresh, task.last);
    return { state: dependencies.every((other) => this.isPast(other!, slot)) ? 'Due' : 'WaitingForDependencies', at };
  }

  /** Whether a view has done all its refreshes up to a time. */
  private isPast(task: Task, time: number): boolean {
    if (task.view.refresh.kind === 'EVERY') return nextSlot(task.view.refresh, task.last) > time;
    return task.last > 0 && (this.nextTime(task) ?? Infinity) > time;
  }

  /** Starts what is due and sets the timer for the rest. */
  private advance(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    let wake = LONGEST_TIMER;
    for (const task of this.tasks.values()) {
      if (task.disabled || task.run !== undefined) continue;
      const { state, at } = this.plan(task);
      if (task.requested || (task.retryAt === undefined ? state === 'Due' : Date.now() >= task.retryAt)) {
        if (this.running < MAX_RUNNING) this.start(task, state === 'Due' && !task.requested);
        continue;
      }
      if (task.retryAt !== undefined) wake = Math.min(wake, task.retryAt - Date.now());
      else if (state === 'Scheduled' && task.fakeTime === undefined) wake = Math.min(wake, at! - Date.now());
    }
    if (this.tasks.size > 0) {
      this.timer = this.outside(() => setTimeout(() => this.advance(), Math.max(wake, 0) + 1));
      this.timer.unref();
    }
    this.notify();
  }

  private start(task: Task, isScheduled: boolean): void {
    const { refresh } = task.view;
    const startedAt = this.now(task);
    const slot = task.retrySlot ?? (isScheduled && refresh.kind === 'EVERY' ? nextSlot(refresh, task.last) : undefined);
    const run: Run = { startedAt, ...(slot === undefined ? {} : { slot }), cancelled: false, done: Promise.resolve() };
    task.run = run;
    task.requested = false;
    task.lastRefreshTime = startedAt;
    delete task.retryAt;
    this.running += 1;
    run.done = this.outside(() => this.perform(task, run));
  }

  private async perform(task: Task, run: Run): Promise<void> {
    const began = performance.now();
    let failure = '';
    try {
      await this.host.refresh(task.view, (query) => {
        run.query = query;
        if (run.cancelled) query.cancel();
      });
    } catch (error) {
      failure = run.cancelled ? 'cancelled' : errorText(describeError(error), false).trim();
    }
    this.running -= 1;
    if (run.query !== undefined) task.lastQuery = run.query;
    delete task.run;
    const now = this.now(task);
    task.lastRefreshTime = now;
    task.exception = failure;
    const retries = refreshSetting(task.view.refresh, 'refresh_retries');
    if (failure === '') {
      task.succeeded = now;
      task.lastSuccessTime = run.startedAt;
      task.lastSuccessDuration = Math.round(performance.now() - began);
    } else if (!run.cancelled && (retries < 0 || task.retries < retries)) {
      const wait = Math.min(refreshSetting(task.view.refresh, 'refresh_retry_initial_backoff_ms') * 2 ** Math.min(task.retries, 40),
        refreshSetting(task.view.refresh, 'refresh_retry_max_backoff_ms'));
      task.retries += 1;
      task.retryAt = Date.now() + wait;
      if (run.slot !== undefined) task.retrySlot = run.slot;
      return this.advance();
    }
    this.finish(task, run.slot, run.startedAt);
    this.advance();
  }

  /** Notes that a refresh and its retries are over. */
  private finish(task: Task, slot: number | undefined, startedAt: number): void {
    const { refresh } = task.view;
    task.retries = 0;
    delete task.ready;
    delete task.retryAt;
    delete task.retrySlot;
    // The slot can be later than the start, because RANDOMIZE FOR also moves refreshes to earlier times.
    task.last = refresh.kind === 'EVERY' ? Math.max(currentSlot(refresh, startedAt), slot ?? 0) :
      refresh.dependsOn === undefined ? this.now(task) : startedAt;
  }

  /** The rows of system.view_refreshes. */
  rows(): readonly Record<string, ColumnValue>[] {
    return [...this.tasks.values()].map((task) => {
      const { state, at } = this.plan(task);
      const query = task.run?.query ?? task.lastQuery;
      const { database, name, uuid } = task.view;
      const next = task.run?.slot ?? task.retryAt ?? at;
      return {
        database, view: name, uuid: normalizeAddressValue('UUID', uuid),
        status: task.run !== undefined ? 'Running' : task.disabled ? 'Disabled' : state === 'Due' ? 'Scheduled' : state,
        last_success_time: seconds(task.lastSuccessTime),
        last_success_duration_ms: task.lastSuccessDuration === undefined ? null : BigInt(task.lastSuccessDuration),
        last_refresh_time: seconds(task.lastRefreshTime), last_refresh_replica: '', next_refresh_time: seconds(next),
        exception: task.exception, retry: BigInt(task.retries),
        progress: query === undefined ? 0 : task.run === undefined || query.totalRows === 0 ? 1 : Math.min(query.readRows / query.totalRows, 1),
        read_rows: BigInt(query?.readRows ?? 0), read_bytes: BigInt(query?.readBytes ?? 0), total_rows: BigInt(Math.max(query?.totalRows ?? 0, query?.readRows ?? 0)),
        written_rows: BigInt(query?.writtenRows ?? 0), written_bytes: BigInt(query?.writtenBytes ?? 0),
      };
    });
  }
}

function cancelRun({ run }: Task): void {
  if (run === undefined) return;
  run.cancelled = true;
  run.query?.cancel();
}
