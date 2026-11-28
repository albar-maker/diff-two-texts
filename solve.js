// A faster drop-in for make.fun's own makefun-diff 1.0.0.
//
// The rule this module answers by (the brief, and the reference's own header):
// a text is cut after every "\n" (the only separator; "\r" is part of its line),
// a last line with no "\n" is a line too, and two lines are equal only when they
// are the same code units, newline or its absence included. The edit script keeps
// the common prefix of lines, then the common suffix of the lines left; between
// them Myers's greedy search runs from the first lines, keeping on each diagonal
// the path reaching furthest into the old text, taking the deletion when a
// deletion and an insertion reach the same point, never moving past either text's
// end, pruning no edge diagonal, and following every run of equal lines as far
// as it goes; the first path to reach both ends is the script. The patch is a
// line "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then each
// hunk's line "@ os ol ns nl" and one line per line it covers ("=" kept, "-"
// deleted, "+" inserted); each run of changes lists its deletions before its
// insertions and shows up to 3 kept lines before and after it, two runs at most
// 6 kept lines apart share a hunk, and a line that ends its text with no
// newline is written with one and followed by a line "%". Identical texts are
// the first line alone.
//
// How this module is fast, without changing an answer:
// - every line is interned once to a small integer id, so the search compares
//   integers, never strings, and equal lines in either text share one id;
// - the search writes every level's furthest points straight into one flat
//   pool (level d lives at pool[d*d .. d*d+2d]), so backtracking reads the
//   exact points the forward search found and no level is ever copied;
// - nothing is cached from one case to the next: every call allocates its own
//   tables and returns its own string.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Two change runs share a hunk when at most this many kept lines lie between them. */
const MERGE_GAP = 2 * CONTEXT;

/**
 * A text's lines, each with its "\n" (the last one without, when the text does
 * not end in one). The empty text has no lines; "\n" has one, an empty line.
 * Lines are interned to integer ids in `ids` (a shared map, so a line in the
 * old text and the same line in the new text get one id) and kept as strings
 * in `raw` for the patch.
 */
function splitLines(text, intern, raw, ids) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  let n = 0;
  for (let i = 0; i < last; i++) {
    const line = parts[i] + '\n';
    let id = intern.get(line);
    if (id === undefined) {
      id = intern.size;
      intern.set(line, id);
    }
    raw[n] = line;
    ids[n] = id;
    n++;
  }
  if (parts[last] !== '') {
    const line = parts[last];
    let id = intern.get(line);
    if (id === undefined) {
      id = intern.size;
      intern.set(line, id);
    }
    raw[n] = line;
    ids[n] = id;
    n++;
  }
  return n;
}

/**
 * The edit script between the middle lines a (old) and b (new), as forward
 * op arrays: kind 0 kept, 1 deleted, 2 inserted; oldIdx the old line's index
 * for kept/deleted, newIdx the new line's index for kept/inserted (-1 else).
 * Returns null when one side is empty (the script is all insertions or all
 * deletions, which the caller builds without a search).
 *
 * The search writes every level's furthest points straight into one flat
 * pool — level d occupies pool[d*d .. d*d + 2d], diagonal k at pool[d*d+k+d]
 * — so backtracking reads the exact points the forward search found and no
 * level is ever copied. The pool starts sized for an edit distance of 4096
 * (past it, it doubles) so the usual case never grows it.
 */
function myersOps(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return null;
  const maxD = n + m;
  const cap = Math.min(maxD, 4096);
  let pool = new Int32Array((cap + 1) * (cap + 1));
  let poolUsed = 0;

  const ensure = (need) => {
    if (need <= pool.length) return;
    let size = pool.length;
    while (size < need) size *= 2;
    const grown = new Int32Array(size);
    grown.set(pool.subarray(0, poolUsed));
    pool = grown;
  };

  // d = 0: no edit, the snake from the first lines.
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  pool[0] = x;
  poolUsed = 1;
  // The previous level's furthest point and whether it holds a diagonal with
  // no point: when neither is a problem, the next level's candidates are all
  // valid and the loop below skips the per-candidate guards.
  let prevMax = x;
  let prevHole = false;
  // Only this diagonal can reach the ends of both texts.
  const endK = n - m;

  let foundD = -1;
  for (let d = 1; d <= maxD; d++) {
    const basePrev = (d - 1) * (d - 1);
    const baseCur = d * d;
    ensure(baseCur + 2 * d + 1);
    // Running pool indices for k = -d, -d+2, ...: the deletion source, the
    // insertion source and this level's slot, each advancing by 2 per step.
    let i1 = basePrev - 2;
    let i2 = basePrev;
    let iw = baseCur;
    let mx = -1;
    let hole = false;
    let done = false;
    if (!prevHole && prevMax < n && prevMax + d <= m) {
      // Fast level: every candidate is valid, so the deletion wins exactly
      // when it reaches at least as far into the old text as the insertion.
      for (let k = -d; k <= d; k += 2, i1 += 2, i2 += 2, iw += 2) {
        let px;
        if (k === -d) px = pool[i2];
        else if (k === d) px = pool[i1] + 1;
        else {
          const v1 = pool[i1];
          const v2 = pool[i2];
          px = v1 + 1 >= v2 ? v1 + 1 : v2;
        }
        let nx = px;
        let ny = nx - k;
        while (nx < n && ny < m && a[nx] === b[ny]) {
          nx++;
          ny++;
        }
        pool[iw] = nx;
        if (nx > mx) mx = nx;
        if (k === endK && nx === n) {
          foundD = d;
          done = true;
          break;
        }
      }
    } else {
      for (let k = -d; k <= d; k += 2, i1 += 2, i2 += 2, iw += 2) {
        // The two candidates from level d-1, each only when the move stays
        // inside both texts; the deletion wins when both reach the same point.
        let px = -1;
        let delOk = false;
        let insOk = false;
        if (k > -d) {
          const v1 = pool[i1];
          if (v1 >= 0 && v1 < n) {
            delOk = true;
            px = v1 + 1;
          }
        }
        if (k < d) {
          const v2 = pool[i2];
          if (v2 >= 0 && v2 - k <= m) {
            insOk = true;
            if (!delOk || v2 > px) px = v2;
          }
        }
        if (!delOk && !insOk) {
          pool[iw] = -1;
          hole = true;
          continue;
        }
        let nx = px;
        let ny = nx - k;
        while (nx < n && ny < m && a[nx] === b[ny]) {
          nx++;
          ny++;
        }
        pool[iw] = nx;
        if (nx > mx) mx = nx;
        if (k === endK && nx === n) {
          foundD = d;
          done = true;
          break;
        }
      }
    }
    poolUsed = baseCur + 2 * d + 1;
    prevMax = mx;
    prevHole = hole;
    if (done) break;
  }

  const D = foundD;
  // Backtrack from the end, mirroring the forward choice at every level
  // (same validity guards, same deletion-on-tie), collecting ops reversed.
  const at = (d, kk) => pool[d * d + kk + d];
  const rKind = [];
  const rOld = [];
  const rNew = [];
  x = n;
  y = m;
  let k = n - m;
  for (let d = D; d >= 1; d--) {
    const w = d - 1;
    const v1 = k - 1 >= -w && k - 1 <= w ? at(w, k - 1) : -1;
    const v2 = k + 1 >= -w && k + 1 <= w ? at(w, k + 1) : -1;
    const delOk = k > -d && v1 >= 0 && v1 < n;
    const insOk = k < d && v2 >= 0 && v2 - k <= m;
    const isDel = delOk && insOk ? v1 + 1 >= v2 : delOk;
    let px;
    let py;
    let sx;
    let sy;
    if (isDel) {
      px = v1;
      py = v1 - (k - 1);
      sx = px + 1;
      sy = py;
    } else {
      px = v2;
      py = v2 - (k + 1);
      sx = px;
      sy = py + 1;
    }
    // The snake from the step's landing point to (x, y): kept lines, latest first.
    for (let ix = x - 1, iy = y - 1; ix >= sx; ix--, iy--) {
      rKind.push(0);
      rOld.push(ix);
      rNew.push(iy);
    }
    if (isDel) {
      rKind.push(1);
      rOld.push(px);
      rNew.push(-1);
    } else {
      rKind.push(2);
      rOld.push(-1);
      rNew.push(py);
    }
    x = px;
    y = py;
    k = isDel ? k - 1 : k + 1;
  }
  // The d = 0 snake from the first lines to (x, y): kept lines, latest first.
  for (let ix = x - 1, iy = y - 1; ix >= 0; ix--, iy--) {
    rKind.push(0);
    rOld.push(ix);
    rNew.push(iy);
  }

  // Reverse into forward order.
  const count = rKind.length;
  const kind = new Uint8Array(count);
  const oldIdx = new Int32Array(count);
  const newIdx = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const j = count - 1 - i;
    kind[i] = rKind[j];
    oldIdx[i] = rOld[j];
    newIdx[i] = rNew[j];
  }
  return { kind, oldIdx, newIdx };
}

/**
 * The patch for one case's input { old, new }, as one JSON string: the
 * makefun-diff/1 patch of the two texts.
 */
export function run(input) {
  const oldText = input.old;
  const newText = input.new;

  // Tokenize and intern both texts with one map, so equal lines share an id.
  const intern = new Map();
  const oldRaw = [];
  const newRaw = [];
  const oldIds = [];
  const newIds = [];
  const N = splitLines(oldText, intern, oldRaw, oldIds);
  const M = splitLines(newText, intern, newRaw, newIds);

  // The common prefix, then the common suffix of the lines left.
  let pre = 0;
  while (pre < N && pre < M && oldIds[pre] === newIds[pre]) pre++;
  let suf = 0;
  while (suf < N - pre && suf < M - pre && oldIds[N - 1 - suf] === newIds[M - 1 - suf]) suf++;

  const n = N - pre - suf;
  const m = M - pre - suf;
  const a = Int32Array.from(oldIds.slice(pre, N - suf));
  const b = Int32Array.from(newIds.slice(pre, M - suf));

  // Forward ops for the whole texts: prefix keeps, the middle script,
  // suffix keeps. kind 0 kept, 1 deleted, 2 inserted.
  const total = pre + n + m + suf;
  const kind = new Uint8Array(total);
  const oldIdx = new Int32Array(total);
  const newIdx = new Int32Array(total);
  let t = 0;
  for (let i = 0; i < pre; i++, t++) {
    kind[t] = 0;
    oldIdx[t] = i;
    newIdx[t] = i;
  }
  if (n === 0) {
    for (let j = 0; j < m; j++, t++) {
      kind[t] = 2;
      oldIdx[t] = -1;
      newIdx[t] = pre + j;
    }
  } else if (m === 0) {
    for (let i = 0; i < n; i++, t++) {
      kind[t] = 1;
      oldIdx[t] = pre + i;
      newIdx[t] = -1;
    }
  } else {
    const mid = myersOps(a, b);
    for (let i = 0; i < mid.kind.length; i++, t++) {
      kind[t] = mid.kind[i];
      oldIdx[t] = mid.oldIdx[i] < 0 ? -1 : pre + mid.oldIdx[i];
      newIdx[t] = mid.newIdx[i] < 0 ? -1 : pre + mid.newIdx[i];
    }
  }
  for (let i = 0; i < suf; i++, t++) {
    kind[t] = 0;
    oldIdx[t] = N - suf + i;
    newIdx[t] = M - suf + i;
  }
  const opCount = t;

  // Counts for the header.
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < opCount; i++) {
    if (kind[i] === 1) deleted++;
    else if (kind[i] === 2) inserted++;
  }

  // Change runs: maximal runs of deletions/insertions. Two runs share a
  // hunk when at most MERGE_GAP kept lines lie between them; a hunk shows
  // up to CONTEXT kept lines before and after each run it holds.
  const hunks = [];
  let i = 0;
  while (i < opCount) {
    if (kind[i] === 0) {
      i++;
      continue;
    }
    let runStart = i;
    while (i < opCount && kind[i] !== 0) i++;
    let runEnd = i; // exclusive
    let winStart = Math.max(0, runStart - CONTEXT);
    let winEnd = Math.min(opCount, runEnd + CONTEXT);
    // Merge following runs while the kept gap between them is small enough.
    for (;;) {
      let j = runEnd;
      while (j < opCount && kind[j] === 0) j++;
      if (j >= opCount) break;
      const gap = j - runEnd;
      if (gap > MERGE_GAP) break;
      let k2 = j;
      while (k2 < opCount && kind[k2] !== 0) k2++;
      runEnd = k2;
      winEnd = Math.min(opCount, runEnd + CONTEXT);
    }
    hunks.push([winStart, winEnd]);
    i = runEnd;
  }

  // Emit the patch.
  const out = [];
  out.push(`${FORMAT} old=${N} new=${M} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`);
  // Old/new line numbers before each op, for the hunk headers.
  const oldBefore = new Int32Array(opCount + 1);
  const newBefore = new Int32Array(opCount + 1);
  for (let q = 0; q < opCount; q++) {
    oldBefore[q + 1] = oldBefore[q] + (kind[q] === 2 ? 0 : 1);
    newBefore[q + 1] = newBefore[q] + (kind[q] === 1 ? 0 : 1);
  }
  for (const [ws, we] of hunks) {
    let ol = 0;
    let nl = 0;
    for (let q = ws; q < we; q++) {
      if (kind[q] !== 2) ol++;
      if (kind[q] !== 1) nl++;
    }
    out.push(`@ ${oldBefore[ws] + 1} ${ol} ${newBefore[ws] + 1} ${nl}\n`);
    // One line per line the hunk covers. Inside each run of changes the
    // deletions come first, then the insertions (the patch's rule); kept
    // lines stay in place between runs.
    for (let q = ws; q < we;) {
      if (kind[q] === 0) {
        const line = oldRaw[oldIdx[q]];
        out.push('=' + line);
        if (line.charCodeAt(line.length - 1) !== 10) out.push('\n%\n');
        q++;
        continue;
      }
      let re = q;
      while (re < we && kind[re] !== 0) re++;
      for (let r = q; r < re; r++) {
        if (kind[r] !== 1) continue;
        const line = oldRaw[oldIdx[r]];
        out.push('-' + line);
        if (line.charCodeAt(line.length - 1) !== 10) out.push('\n%\n');
      }
      for (let r = q; r < re; r++) {
        if (kind[r] !== 2) continue;
        const line = newRaw[newIdx[r]];
        out.push('+' + line);
        if (line.charCodeAt(line.length - 1) !== 10) out.push('\n%\n');
      }
      q = re;
    }
  }
  return out.join('');
}
