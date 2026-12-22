import { AsyncLocalStorage } from 'node:async_hooks';

const sessionTimeZoneContext = new AsyncLocalStorage<string | undefined>();

export function sessionTimeZone(): string | undefined {
  return sessionTimeZoneContext.getStore();
}

export function withSessionTimeZone<T>(timeZone: string | undefined, action: () => T): T {
  return sessionTimeZoneContext.run(timeZone || undefined, action);
}
