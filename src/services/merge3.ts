/**
 * 三方行级合并（diff3 风格）：以 base 为共同祖先，local（本地文件）与 incoming（新模板）
 * 各自相对 base 的变更尽量同时落入；基线区间重叠且变更不同的区域生成显式冲突块
 * （<<<<<<< / ======= / >>>>>>>，两侧内容并存），绝不静默取舍。
 */

/** 升级、诊断与交接使用同一标准。仅剩单侧标记也不能视为已裁决。 */
export function pendingConflicts(text: string): number {
  return Math.max(text.match(/^<{7,}(?:[ \t]|$)/gm)?.length ?? 0, text.match(/^>{7,}(?:[ \t]|$)/gm)?.length ?? 0);
}

export interface MergeHunk {
  /** 基线中被替换的半开区间 [baseStart, baseEnd)（插入型 hunk 两者相等） */
  baseStart: number;
  baseEnd: number;
  /** 替换后的行（空数组 = 纯删除） */
  lines: string[];
}

export interface MergeConflict {
  /** 冲突区域在基线中的半开区间（0 起行号） */
  baseStart: number;
  baseEnd: number;
  /** 本地侧对整个冲突区域的渲染（含区域内未变更的基线行） */
  localLines: string[];
  /** 模板侧对整个冲突区域的渲染 */
  incomingLines: string[];
}

export interface Merge3Result {
  lines: string[];
  conflicts: MergeConflict[];
}

/** LCS 行级 diff（回溯策略与 specService.diffLines 一致），产出「基线区间 → 新行」变更块；
 *  相邻的增/删/改合并为同一块（hunk 粒度与常见合并工具一致），块之间至少隔一行基线匹配。 */
export function diffHunks(base: string[], other: string[]): MergeHunk[] {
  const n = base.length;
  const m = other.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = base[i] === other[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const hunks: MergeHunk[] = [];
  let cur: MergeHunk | null = null;
  const open = (at: number): MergeHunk => {
    if (!cur) {
      cur = { baseStart: at, baseEnd: at, lines: [] };
      hunks.push(cur);
    }
    return cur;
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === other[j]) {
      i++;
      j++;
      cur = null;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      open(i).baseEnd = i + 1;
      i++;
    } else {
      open(i).lines.push(other[j]);
      j++;
    }
  }
  while (i < n) open(i).baseEnd = ++i;
  while (j < m) open(i).lines.push(other[j++]);
  return hunks;
}

/**
 * 三方合并：base = 上一版已物化内容（共同祖先），local = 本地文件现状，
 * incoming = 新模板内容。冲突块格式：
 *
 *   <<<<<<< <labels.local>
 *   （本地侧区域内容）
 *   =======
 *   （模板侧区域内容）
 *   >>>>>>> <labels.incoming>
 *
 * 两侧做出完全相同变更（同区间同内容）时只落入一次，不算冲突；
 * 同一基线点的双侧插入按序并存落入（两侧内容均保留，不静默丢弃）。
 */
export function merge3(
  base: string[],
  local: string[],
  incoming: string[],
  labels: { local: string; incoming: string },
): Merge3Result {
  // split("\n") 后 CRLF 的回车仍在行尾，比较时剥离，输出沿用本地格式。
  const crlf = local.some(line => line.endsWith("\r"));
  const normalize = (line: string) => line.replace(/\r$/, "");
  base = base.map(normalize);
  local = local.map(normalize);
  incoming = incoming.map(normalize);
  const lh = diffHunks(base, local);
  const rh = diffHunks(base, incoming);
  const out: string[] = [];
  const conflicts: MergeConflict[] = [];
  const n = base.length;
  let i = 0;
  let li = 0;
  let ri = 0;

  /** 把 hunks[from, to) 应用到基线 [s, e) 上，得到该侧对整个区域的渲染。 */
  const renderSide = (s: number, e: number, hunks: MergeHunk[], from: number, to: number): string[] => {
    const text: string[] = [];
    let p = s;
    for (let k = from; k < to; k++) {
      const h = hunks[k];
      if (h.baseStart > p) text.push(...base.slice(p, h.baseStart));
      text.push(...h.lines);
      p = Math.max(p, h.baseEnd);
    }
    if (p < e) text.push(...base.slice(p, e));
    return text;
  };

  while (i < n || li < lh.length || ri < rh.length) {
    const L = li < lh.length ? lh[li] : undefined;
    const R = ri < rh.length ? rh[ri] : undefined;
    if (!L && !R) {
      out.push(...base.slice(i));
      break;
    }
    const nextStart = Math.min(L ? L.baseStart : Infinity, R ? R.baseStart : Infinity);
    // 最近的变更起点还在后面：直出基线当前行
    if (nextStart > i) {
      out.push(base[i]);
      i++;
      continue;
    }
    // 区间相交，或一侧纯插入落入另一侧区间内部 = 真正重叠（同点双侧插入不算：按序并存落入）
    const intersects = (a: MergeHunk, b: MergeHunk): boolean =>
      (a.baseStart < b.baseEnd && b.baseStart < a.baseEnd) ||
      (a.baseStart === a.baseEnd && b.baseStart < a.baseStart && a.baseStart < b.baseEnd) ||
      (b.baseStart === b.baseEnd && a.baseStart < b.baseStart && b.baseStart < a.baseEnd);
    if (!L || !R || !intersects(L, R)) {
      // 无重叠：在 i 处的变更按基线顺序落定（两侧同点插入时先落插入侧）
      if (L && L.baseStart === i && R && R.baseStart === i) {
        if (L.baseEnd === i) {
          out.push(...L.lines);
          if (R.baseEnd === i && L.lines.length === R.lines.length &&
              L.lines.every((line, k) => line === R.lines[k])) ri++;
          li++;
        } else {
          out.push(...R.lines);
          ri++;
        }
        continue;
      }
      if (L && L.baseStart === i) {
        out.push(...L.lines);
        i = Math.max(i, L.baseEnd);
        li++;
        continue;
      }
      out.push(...R!.lines);
      i = Math.max(i, R!.baseEnd);
      ri++;
      continue;
    }
    // 冲突：重叠域生长——吸收任一恻与之相交的变更（边界相邻的后续变更不吸收，仍按序落定）
    let e = Math.max(L.baseEnd, R.baseEnd);
    let lEnd = li;
    let rEnd = ri;
    for (;;) {
      let grew = false;
      while (lEnd < lh.length && lh[lEnd].baseStart < e && lh[lEnd].baseEnd > i) {
        e = Math.max(e, lh[lEnd].baseEnd);
        lEnd++;
        grew = true;
      }
      while (rEnd < rh.length && rh[rEnd].baseStart < e && rh[rEnd].baseEnd > i) {
        e = Math.max(e, rh[rEnd].baseEnd);
        rEnd++;
        grew = true;
      }
      if (!grew) break;
    }
    const localView = renderSide(i, e, lh, li, lEnd);
    const incomingView = renderSide(i, e, rh, ri, rEnd);
    li = lEnd;
    ri = rEnd;
    const same = localView.length === incomingView.length && localView.every((l, k) => l === incomingView[k]);
    if (same) {
      out.push(...localView); // 两侧同改：落入一次
    } else {
      conflicts.push({ baseStart: i, baseEnd: e, localLines: localView, incomingLines: incomingView });
      out.push(`<<<<<<< ${labels.local}`, ...localView, "=======", ...incomingView, `>>>>>>> ${labels.incoming}`);
    }
    i = e;
  }
  const lines = crlf ? out.map((line, k) => k + 1 < out.length ? line + "\r" : line) : out;
  return { lines, conflicts };
}
