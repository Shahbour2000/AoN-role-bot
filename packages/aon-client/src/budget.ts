import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The shared game-API budget as the HTTP layer sees it (Phase 6.3a). The implementation lives with the database (`@aon/bot`: api-budget-port.ts);
 * this package only knows the shape, so it stays free of any database dependency.
 *  - `interactive`: commands, buttons, the dashboard. Takes tokens whenever any are left.
 *  - `scheduled`:   the scheduled sync. Takes tokens only while more than the reserve remain, so it can never starve an interactive caller.
 * The class is carried by an AsyncLocalStorage so no call site has to pass it: everything that runs inside `withBudgetClass('scheduled', fn)` is scheduled.
 */
export type BudgetClass = 'interactive' | 'scheduled';
export interface BudgetGrant { granted: number; waitMs: number; blocked: boolean }
export interface BudgetPort {
  /** false = this process is alone: the shared bucket is not consulted at all (no round trip, no pacing). Absent = always consulted. */
  engaged?(): boolean;
  /** Takes up to `want` tokens (1-10) in ONE round trip. Rejects when the budget cannot be reached. */
  acquire(a: { want: number; cls: BudgetClass }): Promise<BudgetGrant>;
  /** Gives back tokens that were not spent. Best effort. */
  release(tokens: number): Promise<void>;
  /** Tells every process that the API answered 429 and said to wait until `untilMs` (epoch milliseconds). Best effort. */
  block(untilMs: number): Promise<void>;
}

const als = new AsyncLocalStorage<BudgetClass>();
export const withBudgetClass = <T>(cls: BudgetClass, fn: () => T): T => als.run(cls, fn);
export const currentBudgetClass = (): BudgetClass => als.getStore() ?? 'interactive';
