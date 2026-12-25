import type { TableSetting } from '../storage/table-description.js';
import type { DataType } from '../storage/types.js';
import type { AlterCommand } from './alter-commands.js';
import type { StorageDeclaration } from './create-table.js';
import { quoteText } from './definition-text.js';
import { parseQueryParameterValue } from './query-parameters.js';
import { settingParameter } from './table-settings.js';

type Parameters = ReadonlyMap<string, string>;

/** Replaces the query parameters among the values of settings, `{name:Type}`, by their values. */
function boundSettings(settings: readonly TableSetting[], parameters: Parameters): readonly TableSetting[] {
  return settings.map((setting) => {
    const parameter = settingParameter(setting);
    if (parameter === undefined) return setting;
    const input = parameters.get(parameter.name);
    if (input === undefined) throw new Error(`Missing value for query parameter '${parameter.name}'`);
    const value = parseQueryParameterValue(parameter.name, parameter.dataType as DataType, input);
    return { ...setting, value: value === null ? 'NULL' : typeof value === 'string' ? quoteText(value) : String(value) };
  });
}

export function boundStorage(storage: StorageDeclaration, parameters: Parameters): StorageDeclaration {
  return storage.settings === undefined ? storage : { ...storage, settings: boundSettings(storage.settings, parameters) };
}

export function boundCommands(commands: readonly AlterCommand[], parameters: Parameters): readonly AlterCommand[] {
  return commands.map((item) => item.group === 'definition' && item.command.kind === 'MODIFY_SETTING'
    ? { ...item, command: { ...item.command, settings: boundSettings(item.command.settings, parameters) } } : item);
}
