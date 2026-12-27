import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Who asked for the work now running. Discord's audit log names the BOT for every role it changes, so the person travels in the audit reason
 * (`… · by:<id>`) and the role log reads it back. No caller has to pass an actor down.
 */
const scope = new AsyncLocalStorage<{ id: string | null }>();
export const runAsActor = <T>(id: string | null, fn: () => T): T => scope.run({ id }, fn);
export const setActor = (id: string): void => { const s = scope.getStore(); if (s) s.id = id; };
export const reasonWithActor = (reason: string): string => { const id = scope.getStore()?.id; return id ? `${reason} · by:${id}` : reason; };
export const actorFromReason = (reason: string | null): string | null => / · by:(\d{5,25})$/.exec(reason ?? '')?.[1] ?? null;
