
import type { BrokerImportPlugin } from './types';
import { cathaySecTwCsvPlugin } from './plugins/cathaySecTwCsvPlugin';
import { sandDollarCsvPlugin } from './plugins/sandDollarCsvPlugin';

const FROZEN_BROKER_PLUGINS: readonly BrokerImportPlugin[] = Object.freeze([
  Object.freeze(sandDollarCsvPlugin),
  Object.freeze(cathaySecTwCsvPlugin),
]);

/**
 * 取得所有內建券商匯入外掛清單（回傳 Object.freeze 凍結陣列）
 *
 * @returns 唯讀凍結外掛清單
 */
export function getBrokerImportPlugins(): readonly BrokerImportPlugin[] {
  return FROZEN_BROKER_PLUGINS;
}

export function getBrokerImportPluginById(pluginId: string): BrokerImportPlugin | undefined {
  return FROZEN_BROKER_PLUGINS.find((plugin) => plugin.id === pluginId);
}
