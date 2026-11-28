import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { redrawUnits, planRedraw } from '../js/complete-redraw.mjs';
import { connected } from '../js/sa1-adjacency.mjs';

const rules = { currentTolerance: 0.1, projectedTolerance: 0.1 };
const unit = (code, starting, projected, area = 0) => ({ code: String(code), x: code, y: 0, starting, projected, area });
const chain = units => ({ units, neighbors: units.map((_, i) => [i - 1, i + 1].filter(j => j >= 0 && j < units.length)) });
const square = (code, x, y) => ({ properties: { SA1_CODE21: code }, geometry: { type: 'Polygon', coordinates: [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]] } });

test('multiple geometry pieces keep one indivisible enrolment record', () => {
  const graph = redrawUnits([square('1', 0, 5), square('1', 2, 5)], () => ({ starting: 12, projected: 20, area: 1 }));
  assert.deepEqual(graph.units, [{ ...unit(1, 12, 20, 1), x: 1.5, y: 5.5, bounds: [0, 5, 3, 6] }]);
  assert.deepEqual(planRedraw(graph, 1, rules), [['1']]);
});

test('shared edge segments connect SA1s, corner contacts do not, and a detached island gets one link', () => {
  const a = square('a', 0, 0), b = square('b', 1, 0), c = square('c', 2, 1);
  b.geometry.coordinates[0].splice(4, 0, [1, 0.5]);
  const graph = redrawUnits([a, b, c], () => ({ starting: 100, projected: 100, area: 1 }));
  assert.deepEqual(graph.links, [[2, 1]]);
  assert.deepEqual(graph.neighbors, [[1], [0, 2], [1]]);
});

test('does not accept a quota-balanced division of disconnected mainland SA1s', () => {
  const graph = chain([unit(1, 50, 50), unit(2, 100, 100), unit(3, 50, 50)]);
  assert.throws(() => planRedraw(graph, 2, rules), /connectivity and enrolment/);
});

test('multipart SA1s cannot bridge non-touching mainland pieces', () => {
  const graph = redrawUnits([square('a', 0, 0), square('b', 1, 0), square('a', 2, 0), square('c', 3, 0)], code => ({
    starting: code === 'b' ? 100 : 50, projected: 0, area: 1
  }));
  assert.deepEqual(graph.links, []);
  assert.throws(() => planRedraw(graph, 2, rules), /connectivity and enrolment/);
});

test('rejects invalid counts, oversized SA1s, and allocations only meeting current quota', () => {
  const units = chain([unit(1, 100, 100), unit(2, 100, 79), unit(3, 100, 100)]);
  assert.throws(() => planRedraw(units, 1.5, rules), /whole number/);
  assert.throws(() => planRedraw(chain([unit(1, 100, 300), unit(2, 100, 100)]), 2, rules), /maximum quota/);
  assert.throws(() => planRedraw(units, 3, rules), /No redraw/);
});

test('uses the configured virtual enrolment credit and lower tolerance for large districts', () => {
  const units = chain([unit(1, 75, 0, 100), unit(2, 125, 0)]);
  const options = { ...rules, currentTolerance: 0.25, largeArea: 80, virtualRate: 0.5 };
  assert.deepEqual(planRedraw(units, 2, options), [['1'], ['2']]);
  assert.throws(() => planRedraw(units, 2, { ...options, virtualRate: 0.6 }), /No redraw/);
  const lower = chain([unit(1, 80, 0, 90), unit(2, 110, 0), unit(3, 110, 0)]);
  const lowerOptions = { ...rules, largeArea: 80, virtualRate: 0.1 };
  assert.throws(() => planRedraw(lower, 3, lowerOptions), /No redraw/);
  assert.equal(planRedraw(lower, 3, { ...lowerOptions, largeLowerTolerance: 0.15 }).length, 3);
});

test('Brisbane 2027 redraws 20, 26 and 42 connected wards within both quotas', () => {
  const source = file => readFileSync(new URL(`../data/${file}`, import.meta.url), 'utf8');
  const { sa1s, data } = runInNewContext(`${source('sa1_2021_bcc_splits.js')}\n${source('sa1_2021_bcc_2026.js')}\n;({ sa1s, data })`);
  const graph = redrawUnits(sa1s, code => {
    const row = data[code];
    return { starting: Number(row.startingEnrolment), projected: Number(row.projectedEnrolment), area: Number(row.area) };
  });
  const { units, pieceNeighbors, piecesByUnit } = graph;
  const byCode = new Map(units.map(row => [row.code, row]));
  const indexes = new Map(units.map((row, i) => [row.code, i]));
  for (const count of [26, 20, 42]) {
    const districts = planRedraw(graph, count, rules);
    assert.equal(districts.length, count);
    assert.equal(districts.flat().length, units.length);
    assert.deepEqual(new Set(districts.flat()), new Set(byCode.keys()));
    for (const district of districts) assert.ok(connected(district.flatMap(code => piecesByUnit[indexes.get(code)]), pieceNeighbors));
    for (const key of ['starting', 'projected']) {
      const avg = units.reduce((sum, row) => sum + row[key], 0) / count;
      for (const district of districts) {
        const total = district.reduce((sum, code) => sum + byCode.get(code)[key], 0);
        assert.ok(total >= 0.9 * avg && total <= 1.1 * avg, `${key}: ${total} vs ${avg}`);
      }
    }
  }
});
