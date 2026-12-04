/**
 * @file registry.ts
 * @description 券商交易匯入外掛唯讀註冊表
 * 僅允許透過程式靜態註冊內建安全外掛，不開放使用者上傳或執行動態外掛腳本。
 */

import type { BrokerImportPlugin } from './types';
import { cathaySecTwCsvPlugin } from './plugins/cathaySecTwCsvPlugin';
import { sandDollarCsvPlugin } from './plugins/sandDollarCsvPlugin';

/** 已註冊並凍結之內建外掛清單（第 0 筆維持預設 sandDollarCsvPlugin） */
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

/**
 * 依外掛識別碼查詢對應的券商匯入外掛
 *
 * @param pluginId - 外掛唯一識別碼
 * @returns 對應的外掛實例，若查無則回傳 undefined
 */
export function getBrokerImportPluginById(pluginId: string): BrokerImportPlugin | undefined {
  return FROZEN_BROKER_PLUGINS.find((plugin) => plugin.id === pluginId);
}
