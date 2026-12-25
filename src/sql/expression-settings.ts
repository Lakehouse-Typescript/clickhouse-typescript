import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExpressionSettings } from './engine.js';
import type { SettingValue } from './settings-catalog.js';

/** What the expressions of the SELECT that runs at the moment can know about their query. */
export const expressionSettings = new AsyncLocalStorage<ExpressionSettings>();

/** The value of a setting for the expressions of the SELECT that runs at the moment, if the user has changed it. */
export function expressionSetting(name: string): SettingValue | undefined {
  return expressionSettings.getStore()?.settings.get(name) as SettingValue | undefined;
}
