import { describe, expect, it } from 'vitest';
import { aiSettingsSchema, envDefaults, storageSettingsSchema, watchSettingsSchema } from '../src/settings/appSettings.js';

describe('admin settings', () => {
  it('starts from the .env values, which are valid', () => {
    const d = envDefaults();
    expect(watchSettingsSchema.safeParse(d.watch).success).toBe(true);
    expect(aiSettingsSchema.safeParse(d.ai).success).toBe(true);
    expect(storageSettingsSchema.safeParse(d.storage).success).toBe(true);
  });

  it('keeps storage settings in safe ranges', () => {
    const ok = envDefaults().storage;
    expect(storageSettingsSchema.safeParse({ ...ok, raw_hours: 1 }).success).toBe(false); // packing needs 2 h
    expect(storageSettingsSchema.safeParse({ ...ok, guard_percent: 99 }).success).toBe(false);
    expect(storageSettingsSchema.safeParse({ ...ok, track_days: 0 }).success).toBe(false);
  });

  it('rejects watch areas that are not boxes and thresholds out of range', () => {
    const ok = envDefaults().watch;
    expect(watchSettingsSchema.safeParse({ ...ok, areas: [[[5, 65], [5, 90]]] }).success).toBe(false); // no height
    expect(watchSettingsSchema.safeParse({ ...ok, areas: [[[95, 65], [24, 90]]] }).success).toBe(false); // lat > 90
    expect(watchSettingsSchema.safeParse({ ...ok, areas: [] }).success).toBe(false);
    expect(watchSettingsSchema.safeParse({ ...ok, dark_minutes: 5 }).success).toBe(false);
    expect(watchSettingsSchema.safeParse({ ...ok, extra: 1 }).success).toBe(true); // unknown keys are dropped
  });

  it('rejects AI limits below 1', () => {
    expect(aiSettingsSchema.safeParse({ ...envDefaults().ai, daily_limit: 0 }).success).toBe(false);
  });
});
