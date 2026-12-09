import { describe, expect, it } from 'vitest';

import {
  handlePartner,
  normalizeWeights,
  parseWeights,
  resizePair,
  weightsToStorage,
  type PanelSectionId,
} from '../src/ui/panelSections';

const open = (...ids: PanelSectionId[]) => new Set<PanelSectionId>(ids);
const weights = (entries: Partial<Record<PanelSectionId, number>>) =>
  new Map(Object.entries(entries) as Array<[PanelSectionId, number]>);
const asObject = (map: ReadonlyMap<PanelSectionId, number>) => Object.fromEntries(map);

describe('panel layout model', () => {
  it('a lone open pane gets weight 1', () => {
    expect(asObject(normalizeWeights(new Map(), open('transfers')))).toEqual({ transfers: 1 });
  });

  it('a newly open pane joins at an equal share', () => {
    const result = normalizeWeights(
      weights({ transfers: 0.6, people: 1.4 }),
      open('transfers', 'invitations', 'people'),
    );
    expect(result.get('transfers')).toBeCloseTo(0.6);
    expect(result.get('invitations')).toBeCloseTo(1);
    expect(result.get('people')).toBeCloseTo(1.4);
  });

  it('collapsing a pane drops its weight and rescales the rest to a mean of 1', () => {
    const result = normalizeWeights(
      weights({ transfers: 0.6, invitations: 1, people: 1.4 }),
      open('transfers', 'invitations'),
    );
    expect([...result.keys()]).toEqual(['transfers', 'invitations']);
    expect(result.get('transfers')).toBeCloseTo(0.75);
    expect(result.get('invitations')).toBeCloseTo(1.25);
  });

  it('nothing open means no weights', () => {
    expect(normalizeWeights(weights({ transfers: 2 }), open()).size).toBe(0);
  });

  it.each([
    ['null', null],
    ['a number', 42],
    ['unparsed text', '{'],
    ['an array', []],
    ['an unknown id', { bogus: 1 }],
    ['a known and an unknown id', { transfers: 2, bogus: 1 }],
    ['zero', { transfers: 0 }],
    ['a negative weight', { transfers: -1 }],
    ['a string weight', { transfers: 'x' }],
    ['an infinite weight', { transfers: Infinity }],
  ])('parseWeights rejects %s', (_case, raw) => {
    expect(parseWeights(raw).size).toBe(0);
  });

  it('parseWeights accepts known ids with positive weights', () => {
    expect(asObject(parseWeights({ transfers: 2, people: 0.5 }))).toEqual({ transfers: 2, people: 0.5 });
  });

  it('weights round-trip through storage', () => {
    const stored = weightsToStorage(weights({ invitations: 0.75, people: 1.25 }));
    expect(stored).toEqual({ invitations: 0.75, people: 1.25 });
    expect(asObject(parseWeights(stored))).toEqual({ invitations: 0.75, people: 1.25 });
  });

  it('a drag moves height between the two panes of a pair', () => {
    const pane = { weight: 1, height: 200, min: 80 };
    const moved = resizePair(pane, pane, 50);
    expect(moved.above).toBeCloseTo(1.25);
    expect(moved.below).toBeCloseTo(0.75);
  });

  it('a drag stops at either pane minimum', () => {
    const pane = { weight: 1, height: 200, min: 80 };
    const down = resizePair(pane, pane, 500);
    expect(down.above).toBeCloseTo(1.6);
    expect(down.below).toBeCloseTo(0.4);
    const up = resizePair(pane, pane, -500);
    expect(up.above).toBeCloseTo(0.4);
    expect(up.below).toBeCloseTo(1.6);
  });

  it('a pair shorter than both minimums keeps its weights', () => {
    expect(resizePair(
      { weight: 0.7, height: 100, min: 80 },
      { weight: 1.3, height: 50, min: 80 },
      20,
    )).toEqual({ above: 0.7, below: 1.3 });
  });

  it('a handle pairs with the nearest open pane above it', () => {
    expect(handlePartner(open('transfers', 'people'), 'people')).toBe('transfers');
    expect(handlePartner(open('transfers', 'invitations', 'people'), 'people')).toBe('invitations');
    expect(handlePartner(open('people'), 'people')).toBeNull();
    expect(handlePartner(open('transfers', 'people'), 'invitations')).toBeNull();
    expect(handlePartner(open('transfers', 'invitations', 'people'), 'transfers')).toBeNull();
  });
});
