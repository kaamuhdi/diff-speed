// A fast Myers diff that is byte-identical to makefun-diff 1.0.0.
//
// The output format is makefun-diff/1: a header line, then hunks of kept,
// deleted and inserted lines. The edit script is the greedy Myers script
// with the same tie-break as the reference (a deletion wins a tie against
// an insertion), so the patch matches the oracle on every input.
//
// Speed comes from removing the reference's per-cell allocations:
//   * lines are interned to small integers (part + trailing-newline flag
//     packed into one id), so the hot loop compares ints, never strings;
//   * the Myers search keeps its frontier in Int32Array snapshots, one
//     per edit depth, and backtracks from them instead of storing a path
//     object per cell;
//   * common prefix/suffix are trimmed up front, and the patch is built
//     straight from the line parts without rebuilding any line string.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

// Line kinds inside a run: 0 = kept, 1 = deleted, 2 = inserted.
const KEEP = 0;
const DEL = 1;
const INS = 2;

function pushRun(runs, kind, count) {
  const last = runs[runs.length - 1];
  if (last !== undefined && last.kind === kind) last.count += count;
  else runs.push({ kind, count });
}

// Greedy Myers search over the middle slices a[off .. off+N) and
// b[off .. off+M), with the reference's exact step order and tie-break.
// The frontier is kept as one Int32Array per edit depth, and the path is
// recovered by backtracking through those snapshots. Returns the runs
// (in order) for the middle section.
function myersRuns(a, b, off, N, M) {
  if (N === 0 && M === 0) return [];
  // Local views so the snake loop indexes without an offset add.
  const A2 = a.subarray(off, off + N);
  const B2 = b.subarray(off, off + M);
  const Vs = [];
  // d = 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < N && y < M && A2[x] === B2[y]) {
    x++;
    y++;
  }
  const v0 = new Int32Array(1);
  v0[0] = x;
  Vs.push(v0);
  if (x === N && y === M) return [{ kind: KEEP, count: x }];

  let D = -1;
  let K = 0;
  const maxEdit = N + M;
  const finalK = N - M;
  for (let d = 1; d <= maxEdit; d++) {
    const v = new Int32Array(2 * d + 1);
    const vp = Vs[d - 1];
    let done = false;
    // Iterate the diagonal index ki = 0..d (k = 2*ki - d, stepped by 2).
    // The deletion predecessor (k-1) sits at ki-1 in V[d-1], the insertion
    // predecessor (k+1) at ki. The edges have only one predecessor.
    let k = -d;
    for (let ki = 0; ki <= d; ki++, k += 2) {
      const xDown = ki > 0 ? vp[ki - 1] : -1;
      const xUp = ki < d ? vp[ki] : -1;
      const canRemove = xDown >= 0 && xDown < N;
      const canAdd = xUp >= 0 && xUp - k - 1 < M;
      if (!canRemove && !canAdd) {
        v[ki] = -1;
        continue;
      }
      // Deletion wins ties, exactly as the reference.
      let nx;
      if (canRemove && (!canAdd || xDown + 1 >= xUp)) nx = xDown + 1;
      else nx = xUp;
      let ny = nx - k;
      while (nx < N && ny < M && A2[nx] === B2[ny]) {
        nx++;
        ny++;
      }
      v[ki] = nx;
      // Only the final diagonal can reach the end (nx = N, ny = M).
      if (k === finalK && nx === N) {
        D = d;
        K = k;
        done = true;
        break;
      }
    }
    Vs.push(v);
    if (done) break;
  }
  if (D < 0) throw new Error('makefun-diff: no edit path found');

  // Backtrack from (D, K), replaying the same choices in reverse.
  const rev = [];
  let cx = N;
  let cy = M;
  let k = K;
  for (let d = D; d >= 1; d--) {
    const vp = Vs[d - 1];
    const ki = (k + d) >> 1;
    const xDown = ki > 0 ? vp[ki - 1] : -1;
    const xUp = ki < d ? vp[ki] : -1;
    const canRemove = xDown >= 0 && xDown < N;
    const canAdd = xUp >= 0 && xUp - (k + 1) < M;
    if (canRemove && (!canAdd || xDown + 1 >= xUp)) {
      // A deletion: from (xDown, xDown - (k-1)) to (xDown + 1, same y),
      // preceded by a snake ending at (cx, cy).
      const px = xDown;
      const py = xDown - (k - 1);
      let kept = 0;
      while (cx > px + 1) {
        cx--;
        cy--;
        kept++;
      }
      if (kept > 0) pushRun(rev, KEEP, kept);
      pushRun(rev, DEL, 1);
      cx = px;
      cy = py;
      k = k - 1;
    } else {
      // An insertion: from (xUp, xUp - (k+1)) to (xUp, that y + 1),
      // preceded by a snake ending at (cx, cy).
      const px = xUp;
      const py = xUp - (k + 1);
      let kept = 0;
      while (cx > px) {
        cx--;
        cy--;
        kept++;
      }
      if (kept > 0) pushRun(rev, KEEP, kept);
      pushRun(rev, INS, 1);
      cx = px;
      cy = py;
      k = k + 1;
    }
  }
  // The d = 0 snake from (0, 0).
  if (cx > 0) pushRun(rev, KEEP, cx);
  rev.reverse();
  return rev;
}

// Write one patch line: op + the line's text, and a '%' marker line when
// the line had no trailing newline.
function written(out, op, part, hasNewline) {
  if (hasNewline) out.push(op + part + '\n');
  else out.push(op + part + '\n%\n');
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // Split into lines. A line is its text without the '\n'; the last part
  // is a line only when it is non-empty, and only the parts before the
  // last one end with '\n'.
  const A = oldText.split('\n');
  const B = newText.split('\n');
  const n = A.length - (A[A.length - 1] === '' ? 1 : 0);
  const m = B.length - (B[B.length - 1] === '' ? 1 : 0);
  const aLast = A.length - 1;
  const bLast = B.length - 1;

  // Intern every line to a small integer: the shared id of its text, with
  // the trailing-newline flag packed into the low bit. Two lines are equal
  // exactly when their packed ids are equal.
  const ids = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const part = A[i];
    let id = ids.get(part);
    if (id === undefined) {
      id = ids.size;
      ids.set(part, id);
    }
    a[i] = (id << 1) | (i < aLast ? 0 : 1);
  }
  for (let j = 0; j < m; j++) {
    const part = B[j];
    let id = ids.get(part);
    if (id === undefined) {
      id = ids.size;
      ids.set(part, id);
    }
    b[j] = (id << 1) | (j < bLast ? 0 : 1);
  }

  // Common prefix, then common suffix of what is left.
  const pn = n < m ? n : m;
  let prefix = 0;
  while (prefix < pn && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  for (const r of myersRuns(a, b, prefix, N, M)) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // Group consecutive delete/insert runs into changes.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // Group changes into hunks: runs at most 2 * CONTEXT kept lines apart
  // share a hunk.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) written(out, '=', A[at], at < aLast);
      for (let i = 0; i < c.dels; i++) written(out, '-', A[c.o + i], c.o + i < aLast);
      for (let i = 0; i < c.ins; i++) written(out, '+', B[c.p + i], c.p + i < bLast);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written(out, '=', A[at], at < aLast);
  }
  return out.join('');
}

export const name = 'makefun-diff';
export const version = '1.0.0';
export const api = 1;
