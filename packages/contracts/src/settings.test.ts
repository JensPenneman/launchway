import { describe, expect, it } from 'vitest';
import { ImageKeepPerApp } from './settings.js';

describe('image keep count', () => {
  it('accepts a keep count of 1 and 10 and rejects 0, 11 and 2.5', () => {
    expect(ImageKeepPerApp.safeParse(1).success).toBe(true);
    expect(ImageKeepPerApp.safeParse(10).success).toBe(true);
    expect(ImageKeepPerApp.safeParse(0).success).toBe(false);
    expect(ImageKeepPerApp.safeParse(11).success).toBe(false);
    expect(ImageKeepPerApp.safeParse(2.5).success).toBe(false);
  });
});
