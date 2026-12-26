import { Settings, type ISettings } from '../../models/index.js';

let cache: { at: number; value: ISettings } | null = null;

export async function getSettings(): Promise<ISettings> {
  if (cache && Date.now() - cache.at < 15_000) return cache.value;
  const value = await Settings.findOneAndUpdate({ _id: 'app' }, { $setOnInsert: { _id: 'app' } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
  if (!value) throw new Error('Settings unavailable');
  cache = { at: Date.now(), value };
  return value;
}
export const clearSettingsCache = () => { cache = null; };
