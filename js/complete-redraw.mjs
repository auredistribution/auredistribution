import { buildAdjacency, connected } from './sa1-adjacency.mjs';

export const redrawGroup = 'REDRAWN DIVISIONS';

// A bounding-box centre keeps the partition independent of the map renderer.
// Include every piece in the centre calculation, but count each SA1 only once.
export function redrawUnits(features, getValues) {
  const units = new Map();
  function extend(bounds, coordinates) {
    if (!coordinates?.length) return;
    if (typeof coordinates[0] !== 'number') {
      coordinates.forEach(part => extend(bounds, part));
      return;
    }
    const [x, y] = coordinates;
    bounds[0] = Math.min(bounds[0], x);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x);
    bounds[3] = Math.max(bounds[3], y);
  }
  for (const feature of features) {
    const code = String(feature.properties.SA1_CODE21);
    if (!units.has(code)) units.set(code, [Infinity, Infinity, -Infinity, -Infinity]);
    extend(units.get(code), feature.geometry?.coordinates);
  }
  const rows = [...units].map(([code, bounds]) => {
    const [west, south, east, north] = bounds;
    const values = getValues(code);
    if (!values || ![west, south, east, north, values.starting, values.projected, values.area].every(Number.isFinite) ||
        Math.min(values.starting, values.projected, values.area) < 0) {
      throw new Error(`Cannot redraw: SA1 ${code} has incomplete geometry or enrolment data.`);
    }
    return { code, ...values, bounds, x: (west + east) / 2, y: (south + north) / 2 };
  });
  return { units: rows, ...buildAdjacency(features, rows) };
}

export function planRedraw({ units, neighbors, pieceNeighbors = neighbors, piecesByUnit }, count, {
  currentTolerance, projectedTolerance, largeArea = 0, virtualRate = 0, largeLowerTolerance = 0
}) {
  if (!Number.isInteger(count) || count < 1 || count > units.length) {
    throw new Error(`Enter a whole number between 1 and ${units.length.toLocaleString()}.`);
  }
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
  const totalStarting = sum(units, 'starting');
  const totalProjected = sum(units, 'projected');
  const current = totalStarting / count;
  const projected = totalProjected / count;
  if (!(current > 0)) throw new Error('This scenario has no current enrolment data to balance.');
  const fits = (value, average, seats, lower, upper = lower) =>
    value >= average * seats * (1 - lower) && value <= average * seats * (1 + upper);
  const fitsDivision = (s, p, area) => {
    const large = largeArea > 0 && area > largeArea;
    const adjustment = large ? area * virtualRate : 0;
    return fits(s + adjustment, current, 1, (large && largeLowerTolerance) || currentTolerance, currentTolerance) &&
      (!projected || fits(p + adjustment, projected, 1, projectedTolerance));
  };
  if (units.some(({ starting, projected: p }) => starting > current * (1 + currentTolerance) ||
      (projected && p > projected * (1 + projectedTolerance)))) {
    throw new Error('At least one SA1 exceeds a division’s maximum quota. Try fewer divisions.');
  }

  // Try geographic cuts, then try growing either side along the adjacency
  // graph. Backtrack when a connected split cannot be subdivided within quota.
  const longitudeScale = Math.cos(sum(units, 'y') / units.length * Math.PI / 180);
  const bearings = Array.from({ length: 8 }, (_, i) => [Math.cos(i * Math.PI / 8), Math.sin(i * Math.PI / 8)]);
  const points = units.map((unit, id) => ({ ...unit, id, positions: bearings.map(([dx, dy]) => unit.x * longitudeScale * dx + unit.y * dy) }));
  let deadline;
  // Check actual polygon pieces too: one multipart SA1 must not act as an
  // invisible shortcut between two distant parts of the same mainland.
  const isConnected = rows => connected(rows.flatMap(({ id }) => piecesByUnit ? piecesByUnit[id] : [id]), pieceNeighbors);
  function flood(sorted) {
    const rank = new Map(sorted.map((row, i) => [row.id, i]));
    const heap = [0], result = [];
    rank.delete(sorted[0].id);
    while (heap.length) {
      const row = sorted[heap[0]];
      const end = heap.pop();
      if (heap.length) {
        let i = 0;
        while (i * 2 + 1 < heap.length) {
          let child = i * 2 + 1;
          if (child + 1 < heap.length && heap[child + 1] < heap[child]) child++;
          if (heap[child] >= end) break;
          heap[i] = heap[child]; i = child;
        }
        heap[i] = end;
      }
      result.push(row);
      for (const next of neighbors[row.id]) {
        if (!rank.has(next)) continue;
        const position = rank.get(next);
        rank.delete(next);
        let i = heap.length;
        while (i && heap[(i - 1) >> 1] > position) {
          heap[i] = heap[(i - 1) >> 1]; i = (i - 1) >> 1;
        }
        heap[i] = position;
      }
    }
    return result;
  }
  function partition(rows, seats, s, p, area, leftSeats = Math.floor(seats / 2)) {
    if (seats === 1) return fitsDivision(s, p, area) && isConnected(rows) ? [rows] : null;
    if (performance.now() > deadline) return null;
    const rightSeats = seats - leftSeats;
    const candidates = [];
    function connectedPrefixes(sorted, reverse) {
      const parents = new Map();
      const result = new Uint8Array(sorted.length + 1);
      let components = 0;
      function root(id) {
        while (parents.get(id) !== id) {
          parents.set(id, parents.get(parents.get(id)));
          id = parents.get(id);
        }
        return id;
      }
      for (let n = 0; n < sorted.length; n++) {
        const i = reverse ? sorted.length - 1 - n : n;
        const { id } = sorted[i];
        parents.set(id, id);
        components++;
        for (const adjacent of neighbors[id]) {
          if (!parents.has(adjacent)) continue;
          const other = root(adjacent);
          if (other !== id) { parents.set(other, id); components--; }
        }
        result[reverse ? i : i + 1] = components === 1;
      }
      return result;
    }
    function inspect(sorted, prefixConnected) {
      const prefix = prefixConnected ? null : connectedPrefixes(sorted, false);
      const suffix = connectedPrefixes(sorted, true);
      let leftS = 0, leftP = 0, leftArea = 0;
      const cuts = [];
      for (let i = 1; i <= sorted.length - rightSeats; i++) {
        const row = sorted[i - 1];
        leftS += row.starting; leftP += row.projected; leftArea += row.area;
        if (i < leftSeats || (prefix && !prefix[i]) || !suffix[i]) continue;
        const viable = (n, ns, np, na) => n === 1 ? fitsDivision(ns, np, na) :
          (largeArea > 0 && na > largeArea) || (fits(ns, current, n, currentTolerance) &&
            (!projected || fits(np, projected, n, projectedTolerance)));
        if (!viable(leftSeats, leftS, leftP, leftArea) || !viable(rightSeats, s - leftS, p - leftP, area - leftArea)) continue;
        const score = Math.abs(leftS / current - leftSeats) + (projected ? Math.abs(leftP / projected - leftSeats) : 0);
        cuts.push({ sorted, i, score, leftS, leftP, leftArea });
      }
      cuts.sort((a, b) => a.score - b.score);
      candidates.push(...cuts.slice(0, 6));
    }
    bearings.forEach((_, bearing) => {
      if (performance.now() > deadline) return;
      const sorted = [...rows].sort((a, b) => a.positions[bearing] - b.positions[bearing] || a.code.localeCompare(b.code));
      inspect(sorted, false);
      inspect(flood(sorted), true);
      inspect(flood([...sorted].reverse()), true);
    });
    candidates.sort((a, b) => a.score - b.score);
    for (const { sorted, i, leftS, leftP, leftArea } of candidates) {
      if (performance.now() > deadline) break;
      const left = partition(sorted.slice(0, i), leftSeats, leftS, leftP, leftArea);
      if (!left) continue;
      const right = partition(sorted.slice(i), rightSeats, s - leftS, p - leftP, area - leftArea);
      if (right) return left.concat(right);
    }
    return null;
  }

  const totalArea = sum(units, 'area');
  const half = Math.floor(count / 2);
  // Give nearby starting splits their own time limits so an unproductive
  // balanced split cannot use the entire search budget.
  const startingSplits = count === 1 ? [0] : [half, half - 1, half + 1, half - 2, half + 2]
    .filter(left => left > 0 && left < count);
  for (const leftSeats of startingSplits) {
    const timeLimit = startingSplits.length === 1 ? 2000 : (leftSeats === half ? 750 : 1000);
    deadline = performance.now() + timeLimit;
    const districts = partition(points, count, totalStarting, totalProjected, totalArea, leftSeats);
    // Recompute actual totals for each district independently of prefix sums.
    if (districts?.every(rows => isConnected(rows) && fitsDivision(sum(rows, 'starting'), sum(rows, 'projected'), sum(rows, 'area')))) {
      return districts.map(rows => rows.map(row => row.code));
    }
  }
  throw new Error(`No redraw meeting the connectivity and enrolment quotas was found for ${count} divisions. Try a different number.`);
}

export function redrawNames(count, reserved) {
  const names = [];
  for (let i = 1; names.length < count; i++) {
    const name = `Redraw ${i}`;
    if (!reserved.has(name)) names.push(name);
  }
  return names;
}

export function redrawColours(count) {
  const offset = Math.random() * 360;
  const colours = Array.from({ length: count }, (_, i) => {
    const hue = ((offset + 360 * i / count) % 360) / 60;
    const lightness = [0.48, 0.58, 0.68][i % 3];
    const chroma = (1 - Math.abs(2 * lightness - 1)) * 0.72;
    const x = chroma * (1 - Math.abs(hue % 2 - 1));
    const rgb = [[chroma, x, 0], [x, chroma, 0], [0, chroma, x], [0, x, chroma], [x, 0, chroma], [chroma, 0, x]][Math.floor(hue)];
    return '#' + rgb.map(value => Math.round(255 * (value + lightness - chroma / 2)).toString(16).padStart(2, '0')).join('');
  });
  for (let i = colours.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [colours[i], colours[j]] = [colours[j], colours[i]];
  }
  return colours;
}

export function mountCompleteRedraw(list, getCount, getUnits, rules, apply) {
  const panel = document.createElement('div');
  panel.className = 'complete-redraw';
  panel.innerHTML = `<button type="button" class="button button-outline" aria-haspopup="dialog">Complete Redraw</button>
    <p role="status"></p>`;
  const dialog = document.createElement('dialog');
  dialog.className = 'complete-redraw-dialog';
  dialog.setAttribute('aria-labelledby', 'complete-redraw-title');
  dialog.innerHTML = `<form>
    <h2 id="complete-redraw-title">Complete Redraw</h2>
    <p>Replace the current divisions with new ones that meet current and available projected enrolment quotas.</p>
    <p>SA1s must share a boundary within a division. Islands and other detached areas can connect through a single link to nearby land.</p>
    <label>Number of divisions <input type="number" min="1" step="1" required autofocus></label>
    <p role="status"></p>
    <footer>
      <button type="button" class="button button-outline">Cancel</button>
      <button type="submit" class="button">Redraw divisions</button>
    </footer>
  </form>`;
  list.after(panel);
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const input = form.querySelector('input');
  const button = form.querySelector('[type="submit"]');
  const status = form.querySelector('[role="status"]');
  const result = panel.querySelector('[role="status"]');
  let graph;
  panel.querySelector('button').addEventListener('click', () => {
    input.value = getCount() || 1;
    status.textContent = '';
    result.textContent = '';
    dialog.showModal();
  });
  form.querySelector('[type="button"]').addEventListener('click', () => dialog.close());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const count = input.valueAsNumber;
    button.disabled = true;
    input.disabled = true;
    status.textContent = 'Finding a quota-balanced redraw…';
    try {
      // Allow the status to paint before the search starts.
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      if (!dialog.open) return;
      graph ??= getUnits();
      apply(planRedraw(graph, count, rules));
      dialog.close();
      result.textContent = `Redrew ${count} ${count === 1 ? 'division' : 'divisions'} within quota.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      input.disabled = false;
      button.disabled = false;
    }
  });
}
