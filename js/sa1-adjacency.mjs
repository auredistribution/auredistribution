// Use shared boundary segments, not shared corners. Quantized collinear
// intervals also match boundaries digitized with extra vertices on one side.
export function buildAdjacency(features, units) {
  const indexes = new Map(units.map((unit, i) => [unit.code, i]));
  const neighbors = units.map(() => new Set());
  const pieces = [], pieceNeighbors = [], piecesByUnit = units.map(() => []);
  const lines = new Map();
  const gcd = (a, b) => b ? gcd(b, a % b) : a;
  function link(a, b) {
    if (a === b) return;
    pieceNeighbors[a].add(b);
    pieceNeighbors[b].add(a);
    const u = pieces[a].owner, v = pieces[b].owner;
    if (u !== v) {
      neighbors[u].add(v);
      neighbors[v].add(u);
    }
  }
  for (const { geometry, properties } of features) {
    const owner = indexes.get(String(properties.SA1_CODE21));
    const polygons = geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates];
    for (const polygon of polygons) {
      const id = pieces.length;
      let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
      for (const [x, y] of polygon[0]) {
        west = Math.min(west, x); south = Math.min(south, y);
        east = Math.max(east, x); north = Math.max(north, y);
      }
      pieces.push({ owner, west, south, east, north, x: (west + east) / 2, y: (south + north) / 2 });
      pieceNeighbors.push(new Set());
      piecesByUnit[owner].push(id);
      for (const ring of polygon) {
        let [x, y] = ring.at(-1).map(v => Math.round(v * 1e7));
        for (const point of ring) {
          const [nextX, nextY] = point.map(v => Math.round(v * 1e7));
          let dx = nextX - x, dy = nextY - y;
          if (dx || dy) {
            const scale = gcd(Math.abs(dx), Math.abs(dy)) * (dx < 0 || (!dx && dy < 0) ? -1 : 1);
            dx /= scale; dy /= scale;
            const key = `${dx},${dy},${BigInt(dx) * BigInt(y) - BigInt(dy) * BigInt(x)}`;
            if (!lines.has(key)) lines.set(key, []);
            const a = dx ? x : y, b = dx ? nextX : nextY;
            lines.get(key).push([Math.min(a, b), Math.max(a, b), id]);
          }
          x = nextX; y = nextY;
        }
      }
    }
  }
  for (const segments of lines.values()) {
    if (segments.length < 2) continue;
    segments.sort((a, b) => a[0] - b[0]);
    for (let i = 0; i < segments.length; i++) {
      const [, end, a] = segments[i];
      for (let j = i + 1; j < segments.length && segments[j][0] < end; j++) link(a, segments[j][2]);
    }
  }

  const components = [];
  const visited = new Set();
  for (let i = 0; i < pieces.length; i++) {
    if (visited.has(i)) continue;
    const queue = [i];
    visited.add(i);
    for (const node of queue) for (const adjacent of pieceNeighbors[node]) {
      if (!visited.has(adjacent)) { visited.add(adjacent); queue.push(adjacent); }
    }
    components.push(queue);
  }
  components.sort((a, b) => b.length - a.length);

  // Give each detached component one connection to the main network, at the
  // closest pair of SA1 extents. A single link cannot shortcut between mainland SA1s.
  const links = [];
  for (const island of components.slice(1)) {
    let best = Infinity, bestCentre = Infinity, pair;
    for (const a of island) for (const b of components[0]) {
      const { west: w1, south: s1, east: e1, north: n1, x: x1, y: y1 } = pieces[a];
      const { west: w2, south: s2, east: e2, north: n2, x: x2, y: y2 } = pieces[b];
      const scale = Math.cos((y1 + y2) * Math.PI / 360);
      const dx = Math.max(0, w1 - e2, w2 - e1) * scale;
      const dy = Math.max(0, s1 - n2, s2 - n1);
      const distance = dx * dx + dy * dy;
      if (distance > best) continue;
      const centre = ((x1 - x2) * scale) ** 2 + (y1 - y2) ** 2;
      if (distance === best && centre >= bestCentre) continue;
      best = distance; bestCentre = centre; pair = [a, b];
    }
    link(...pair);
    links.push(pair);
  }
  return { neighbors: neighbors.map(set => [...set]), pieceNeighbors, piecesByUnit, links };
}

export function connected(ids, neighbors) {
  const remaining = new Set(ids);
  const start = ids[0];
  const queue = [start];
  remaining.delete(start);
  for (const id of queue) for (const next of neighbors[id]) {
    if (remaining.delete(next)) queue.push(next);
  }
  return remaining.size === 0;
}
