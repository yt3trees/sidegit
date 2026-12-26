// ログ画面の「マップ」: 今どこで止まっていて次に何をするかを見る画面。
// 現在時刻の線の上に PR を要対応の順で、下に前回の確認から増えたコミットをブランチごとにまとめて並べる。
// 確認済みのコミットも直近の分は薄く残し、流れを追えるようにする。
// 過去のコミットを調べるのは「履歴」の役割なので、ここにはすべてを出さない。
// ここでは配置の計算と HTML の組み立てだけを行い、読み込みや操作は log-view.js が受け持つ
(function (global) {
  'use strict';
  const { escapeHtml: esc } = global.SideGitDiff;

  const TRUNK_COLOR = '#c9d1d9';
  const COLORS = ['#58a6ff', '#a371f7', '#d29922', '#3fb950', '#f778ba', '#39c5cf', '#f0883e', '#ff7b72'];
  const AVATAR_COLORS = ['#1f6feb', '#8957e5', '#9e6a03', '#238636', '#bf4b8a', '#1b7c83', '#bd561d', '#b62324'];
  const TRUNK_NAMES = ['main', 'master', 'trunk'];
  const LEFT = 94; // 時刻の列を含む、幹の線までの幅
  const LANE_W = 26;
  const ROW_H = 46;
  const HEAD_H = 44;
  const NOW_H = 28;
  const NOTE_H = 30;
  const UPCOMING_LIMIT = 6;
  const DAY = 86400;
  const RECENT_DAYS = 7; // 確認済みでも残す日数。一度も確認していないリポジトリでは新着とみなす日数
  const OPEN_LIMIT = 20; // 開いたブランチに並べるコミット数

  // PR を次に動くべき人・状態で分ける。上ほど先に手を付けるもの
  const SECTIONS = [
    { key: 'review', title: 'あなたのレビュー待ち', act: true },
    { key: 'fix', title: 'あなたの修正待ち', act: true },
    { key: 'merge', title: 'マージできる', act: true },
    { key: 'wait', title: 'ほかの人・チェック待ち', act: false },
  ];

  /** 次の一手。戻り値は [区分, 表示する文] */
  function nextStep(pr, knowsMe) {
    if (pr.draft) return ['wait', '下書き'];
    if (pr.reviewRequested) return ['review', 'レビューする'];
    const c = pr.checks;
    const problem = pr.conflict ? ['競合を解消する', '競合の解消待ち']
      : pr.review === 'changes' ? ['修正依頼に対応する', '修正待ち']
        : c?.failed ? ['失敗したチェックを直す', 'チェックの修正待ち']
          : pr.mergeState === 'behind' ? [`${pr.target} を取り込む`, `${pr.target} の取り込み待ち`] : null;
    // 自分が誰かわからないときは、見落とさないよう対応が必要な側に入れる
    if (problem) return pr.mine || !knowsMe ? ['fix', problem[0]] : ['wait', problem[1]];
    if (!c) return ['wait', 'チェック未取得'];
    if (c.pending) return ['wait', 'チェックの完了待ち'];
    if (pr.review === 'waiting') return ['wait', 'レビュー待ち'];
    if (pr.mergeState === 'blocked') return ['wait', 'マージ条件が未達'];
    return ['merge', 'マージする'];
  }

  function hashOf(text) {
    let h = 0;
    for (const ch of text) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return h;
  }

  function initials(name) {
    const words = String(name).trim().split(/[\s._-]+/).filter(Boolean);
    if (!words.length) return '?';
    const first = [...words[0]][0];
    const second = words.length > 1 ? [...words[1]][0] : '';
    return (/^[\x21-\x7e]$/.test(first) && /^[a-z]$/i.test(second) ? first + second : first).toUpperCase();
  }
  const avatarColor = (name) => AVATAR_COLORS[hashOf(name) % AVATAR_COLORS.length];
  const avatar = (name) => `<span class="lvm-avatar" style="background:${avatarColor(name)}" aria-hidden="true">${esc(initials(name))}</span>`;

  const pad = (n) => String(n).padStart(2, '0');
  const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  function timeLabel(ts, now) {
    const d = new Date(ts * 1000);
    if (d.toDateString() === now.toDateString()) return clock(d);
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`;
    return `${d.getFullYear()}/${d.getMonth() + 1}`;
  }
  function ago(ts, now) {
    const s = Math.max(0, now.getTime() / 1000 - ts);
    if (s < 60) return 'たった今';
    if (s < 3600) return `${Math.floor(s / 60)}分前`;
    if (s < DAY) return `${Math.floor(s / 3600)}時間前`;
    if (s < DAY * 30) return `${Math.floor(s / DAY)}日前`;
    if (s < DAY * 365) return `${Math.floor(s / (DAY * 30))}か月前`;
    return `${Math.floor(s / (DAY * 365))}年前`;
  }

  // origin/feature/a と feature/a を同じブランチとして扱うための名前
  const logicalName = (r) => (r.kind === 'remote' ? r.name.replace(/^[^/]+\//, '') : r.name);

  function mergedName(subject) {
    const m = /^Merge (?:remote-tracking )?branch '([^']+)'/.exec(subject) || /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(subject);
    return m ? m[1].replace(/^origin\//, '') : '';
  }

  /**
   * コミットを「どのブランチで作られたか」に振り分け、ブランチごとに 1 本のレーンを割り当てる。
   * Git はコミットの所属ブランチを記録しないため、最初の親をたどって推定する。
   * list: 子が親より先に並んだ履歴 (先頭に hash が 'WT' の未コミット行を含みうる)
   * prs: 開いている PR。null は PR を扱わない (対応するリモートがない・まだ読めていない)
   * seen: 前回の確認 { tips: 各ブランチの先端, at: 秒 }。expanded: コミットを開いている行の key
   */
  function build({ list, refs, head, headBranch, truncated, showAll, prs = null, knowsMe = false, note = '', seen = null, expanded = new Set(), now = new Date() }) {
    const row = new Map(list.map((c, i) => [c.hash, i]));
    const at = (hash) => list[row.get(hash)];
    const reach = (starts) => {
      const seen = new Set();
      const stack = starts.filter((h) => row.has(h));
      while (stack.length) {
        const h = stack.pop();
        if (seen.has(h)) continue;
        seen.add(h);
        for (const p of at(h).parents) if (row.has(p)) stack.push(p);
      }
      return seen;
    };

    const groups = new Map();
    for (const r of refs) {
      if (r.kind === 'tag' || !row.has(r.target)) continue;
      const name = logicalName(r);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(r);
    }
    const trunkName = TRUNK_NAMES.find((n) => groups.has(n)) || (groups.has(headBranch) ? headBranch : groups.keys().next().value) || '';

    // 1 つの名前につき最も進んだ先端を使う。ローカルとリモートが枝分かれしていれば別のブランチとして並べる
    const candidates = [];
    for (const [name, members] of groups) {
      members.sort((a, b) => (a.kind === 'local' ? 0 : 1) - (b.kind === 'local' ? 0 : 1));
      const tips = members.filter((r, i) => !members.some((o, j) => (
        o.target === r.target ? j < i : row.get(o.target) < row.get(r.target) && reach([o.target]).has(r.target))));
      tips.forEach((r, i) => candidates.push({
        name: i ? r.name : name,
        ref: (i ? r : members[0]).name,
        tip: r.target,
        trunk: name === trunkName && i === 0,
      }));
    }
    // 他のブランチの途中にある先端を先に処理し、積み重ねたブランチの境目を残す
    candidates.sort((a, b) => b.trunk - a.trunk || row.get(b.tip) - row.get(a.tip));

    const owner = new Map();
    const branches = [];
    const claim = (b) => {
      b.commits = [];
      for (let h = b.tip; row.has(h) && !owner.has(h); h = at(h).parents[0]) {
        owner.set(h, b);
        b.commits.push(h);
      }
      if (b.commits.length) branches.push(b);
    };
    candidates.forEach(claim);
    // ブランチ名が残っていないコミット (統合後に削除されたブランチなど)
    const mergedAs = new Map();
    for (const c of list) {
      for (const p of c.parents.slice(1)) if (!mergedAs.has(p)) mergedAs.set(p, mergedName(c.subject));
      if (c.hash !== 'WT' && !owner.has(c.hash)) claim({ name: mergedAs.get(c.hash) || '', ref: null, tip: c.hash, trunk: !branches.length });
    }
    let trunk = branches.find((b) => b.trunk) || null;

    if (row.has('WT')) {
      const b = owner.get(head);
      if (b && b.commits[0] === head) {
        b.commits.unshift('WT');
        owner.set('WT', b);
      } else {
        const own = { name: headBranch || 'HEAD', ref: headBranch, tip: 'WT', trunk: !branches.length, commits: ['WT'] };
        owner.set('WT', own);
        branches.push(own);
        trunk ||= own;
      }
    }

    // 幹にまだ入っていないブランチ
    const inTrunk = reach(trunk ? [trunk.tip] : []);
    const open = branches.filter((b) => !b.trunk && b.ref && b.tip !== 'WT' && !inTrunk.has(b.tip))
      .sort((a, b) => at(b.tip).timestamp - at(a.tip).timestamp);
    // PR とブランチの対応。先端が一致するものを優先し、取得が古いときは名前で探す。fork の同名ブランチは取り違えない
    const branchOf = (pr) => {
      const own = owner.get(pr.head);
      if (own && !own.trunk && (own.tip === pr.head || own.name === pr.source)) return own;
      return (!pr.fromFork && branches.find((b) => !b.trunk && b.ref && b.name === pr.source && !inTrunk.has(b.tip))) || null;
    };
    const allPrs = (prs || []).map((pr) => {
      const [section, next] = nextStep(pr, knowsMe);
      return { kind: 'pr', pr, section, next, b: branchOf(pr), h: ROW_H };
    });
    const sections = SECTIONS.map((sec) => ({
      ...sec,
      title: sec.key === 'fix' && !knowsMe ? '修正が必要' : sec.title,
      // 同じ区分の中では自分の PR を先に出す。それ以外は届いた順 (新しい順) のまま
      prs: allPrs.filter((i) => i.section === sec.key).sort((a, b) => b.pr.mine - a.pr.mine),
    })).filter((sec) => sec.prs.length);
    const withPr = new Set(allPrs.map((i) => i.b));
    const plain = open.filter((b) => !withPr.has(b)).map((b) => ({ kind: 'branch', b, h: ROW_H }));
    const cut = (items) => (showAll ? items : items.slice(0, UPCOMING_LIMIT));
    const items = [
      ...(note ? [{ kind: 'note', h: NOTE_H }] : []),
      ...sections.flatMap((sec) => [{ kind: 'section', title: sec.title, act: sec.act, count: sec.prs.length, h: NOTE_H }, ...cut(sec.prs)]),
      ...(prs && plain.length ? [{ kind: 'group', count: plain.length, h: NOTE_H }] : []),
      ...cut(plain),
    ];
    let upHeight = 0;
    for (const i of items) { i.y = upHeight; upHeight += i.h; }
    const extra = sections.reduce((n, sec) => n + Math.max(0, sec.prs.length - UPCOMING_LIMIT), 0) + Math.max(0, plain.length - UPCOMING_LIMIT);
    const upcoming = [...new Set(items.map((i) => i.b).filter(Boolean))];
    for (const b of upcoming) {
      b.upcoming = true;
      const own = [...reach([b.tip])].filter((h) => !inTrunk.has(h));
      b.ahead = own.length;
      b.aheadPartial = truncated && own.some((h) => at(h).parents.some((p) => !row.has(p)));
    }

    // 前回の確認から増えたコミットをブランチごとにまとめる。確認した先端が 1 つも残っていなければ日時で分ける
    const known = (seen?.tips || []).filter((h) => row.has(h));
    const seenSet = known.length ? reach(known) : null;
    const recent = now.getTime() / 1000 - RECENT_DAYS * DAY;
    const since = seen ? seen.at : recent;
    const isNew = (h) => h !== 'WT' && (seenSet ? !seenSet.has(h) : at(h).timestamp > since);
    const collect = (test, prefix) => branches.map((b) => ({ b, key: prefix + (b.ref || b.name || b.tip), commits: b.commits.filter(test) }))
      .filter((g) => g.commits.length)
      .map((g) => ({ ...g, time: Math.max(...g.commits.map((h) => at(h).timestamp)) }))
      .sort((a, b) => b.time - a.time);
    const news = collect(isNew, '');
    const old = seen ? collect((h) => h !== 'WT' && !isNew(h) && at(h).timestamp > recent, 'seen:') : [];
    const lines = [];
    if (row.has('WT')) lines.push({ kind: 'commit', b: owner.get('WT'), hash: 'WT', h: ROW_H });
    lines.push({ kind: 'since', h: NOTE_H });
    // 開いているブランチの中にマージや分岐元の行が見えていれば、実際のつながりに沿ってその隣に並べる。
    // マージ済みのブランチはマージのすぐ下、まだのものは自分に含まれるコミットのすぐ上に置く
    const below = new Map();
    const above = new Map();
    const parentOf = new Map();
    for (const groups of [news, old]) {
      const shownIn = new Map();
      const mergedAt = new Map();
      for (const g of groups) {
        if (!expanded.has(g.key)) continue;
        for (const h of g.commits.slice(0, OPEN_LIMIT)) {
          shownIn.set(h, g);
          for (const p of at(h).parents.slice(1)) mergedAt.set(p, h);
        }
      }
      const placedIn = new Map();
      const attach = (g, host, map, hash) => {
        for (let up = host; up; up = parentOf.get(up)) if (up === g) return false; // 互いの中に入ると両方とも消える
        parentOf.set(g, host);
        const from = placedIn.get(g);
        if (from) from.splice(from.indexOf(g), 1);
        if (!map.has(hash)) map.set(hash, []);
        map.get(hash).push(g);
        placedIn.set(g, map.get(hash));
        return true;
      };
      for (const g of groups) {
        const merge = mergedAt.get(g.b.tip);
        if (g.b.trunk || !merge || g.commits[0] !== g.b.tip) continue;
        // 取り込んだ側の古いコミットもこのブランチから分かれていれば、分岐元が上に来ないようその下まで下げる
        const host = shownIn.get(merge);
        const root = g.commits.at(-1);
        attach(g, host, below, host.commits.slice(0, OPEN_LIMIT).findLast((h) => h === merge || reach([h]).has(root)));
      }
      if (!shownIn.size) continue;
      // 並べ替えるたびに上下が変わるため、自分に含まれるコミットが上に残らなくなるまで繰り返す
      const fixed = new Set(parentOf.keys());
      const reached = new Map(groups.map((g) => [g, reach([g.commits[0]])]));
      const place = () => {
        const rows = [];
        const walk = (g) => {
          rows.push({ g });
          if (!expanded.has(g.key)) return;
          for (const hash of g.commits.slice(0, OPEN_LIMIT)) {
            (above.get(hash) || []).forEach(walk);
            rows.push({ g, hash });
            (below.get(hash) || []).forEach(walk);
          }
        };
        groups.filter((g) => !parentOf.has(g)).forEach(walk);
        for (const g of groups) {
          if (g.b.trunk || fixed.has(g)) continue;
          for (const l of rows) {
            if (l.g === g) break;
            if (l.hash && reached.get(g).has(l.hash) && attach(g, l.g, above, l.hash)) return true;
          }
        }
        return false;
      };
      // 互いに取り込み合うブランチは順序が決まらず、入れ替わり続けることがあるので回数を区切る
      for (let i = groups.length * 2; i > 0 && place(); i--);
    }
    const addGroup = ({ b, key, commits }, done) => {
      const open = expanded.has(key);
      lines.push({ kind: 'news', b, key, commits, open, done, merged: !b.trunk && inTrunk.has(b.tip), h: ROW_H });
      if (!open) return;
      for (const hash of commits.slice(0, OPEN_LIMIT)) {
        for (const g of above.get(hash) || []) addGroup(g, done);
        lines.push({ kind: 'commit', b, hash, done, h: ROW_H });
        for (const g of below.get(hash) || []) addGroup(g, done);
      }
      if (commits.length > OPEN_LIMIT) lines.push({ kind: 'more', b, count: commits.length - OPEN_LIMIT, h: NOTE_H });
    };
    for (const g of news) if (!parentOf.has(g)) addGroup(g, false);
    if (!news.length) lines.push({ kind: 'none', h: ROW_H });
    if (seen) lines.push({ kind: 'seen', h: NOTE_H });
    for (const g of old) if (!parentOf.has(g)) addGroup(g, true);
    let downHeight = 0;
    for (const l of lines) { l.y = downHeight; downHeight += l.h; }
    const newCount = news.reduce((n, g) => n + g.commits.length, 0);

    const lineOf = new Map(lines.flatMap((l, i) => (l.kind === 'commit' ? [[l.hash, i]] : [])));
    // 縦線が占める行の範囲。-1 は現在時刻の線まで伸びることを表す
    for (const b of branches) {
      const own = lines.flatMap((l, i) => (l.b === b ? [i] : []));
      b.shown = b.trunk || b.upcoming || own.length > 0;
      // 未コミットの変更は現在の作業なので、必ず今の線につなぐ
      const first = own.find((i) => lines[i].kind === 'news');
      // 先端を取り込んだマージの行が上に見えていれば、そこからつなぐ
      const merge = b.trunk || first === undefined || lines[first].commits[0] !== b.tip ? -1
        : lines.findLastIndex((l, i) => i < first && l.kind === 'commit' && at(l.hash).parents.indexOf(b.tip) > 0);
      b.merge = merge < 0 ? null : lines[merge];
      b.top = b.trunk || b.upcoming || owner.get('WT') === b ? -1 : b.merge ? merge : own[0];
      b.bottom = b.trunk ? lines.length : own.length ? own.at(-1) : -1;
      // 分岐元のコミットが下に見えていれば、そこまで線を伸ばす
      const fork = b.trunk || first === undefined ? undefined : lineOf.get(at(b.commits.at(-1)).parents[0]);
      b.fork = fork > b.bottom ? lines[fork] : null;
      // 互いに取り込み合うブランチは分岐元が上に来ることがある。違う場所へつながないよう、線を戻さない
      b.loose = fork !== undefined && !b.fork;
      if (b.fork) b.bottom = fork;
    }

    const laneEnds = [];
    const placed = [];
    const rest = branches.filter((b) => b.shown && !b.trunk && !b.upcoming).sort((a, b) => a.top - b.top);
    for (const b of [...(trunk ? [trunk] : []), ...upcoming, ...rest]) {
      let lane = b.trunk ? 0 : 1;
      while (laneEnds[lane] !== undefined && laneEnds[lane] >= b.top) lane++;
      laneEnds[lane] = b.bottom;
      b.lane = lane;
      if (b.trunk) b.color = TRUNK_COLOR;
      else {
        // 名前から決めた色を優先し、同時に並ぶブランチと重なるときだけ次の色へずらす
        const used = new Set(placed.filter((o) => o.top <= b.bottom && b.top <= o.bottom).map((o) => o.color));
        const start = hashOf(b.name) % COLORS.length;
        b.color = COLORS[start];
        for (let i = 0; i < COLORS.length; i++) {
          const color = COLORS[(start + i) % COLORS.length];
          if (!used.has(color)) { b.color = color; break; }
        }
      }
      placed.push(b);
    }

    const remotes = refs.filter((r) => r.kind === 'remote');
    // 表示していないリモートブランチがあると Push 済みかを判断できない
    const pushed = remotes.length && remotes.every((r) => row.has(r.target)) ? reach(remotes.map((r) => r.target)) : null;
    // PR のマージでできた可能性があるコミット。スカッシュは普通のコミットと見分けられないため、幹の上はすべて含める
    const merges = new Set(list.filter((c) => c.hash !== 'WT' && (c.parents.length > 1 || owner.get(c.hash).trunk) && (!pushed || pushed.has(c.hash))).map((c) => c.hash));
    const laneRefs = new Set(branches.map((b) => b.ref));
    const badges = new Map();
    for (const r of refs) {
      const b = owner.get(r.target);
      if (!b || (r.kind !== 'tag' && (laneRefs.has(r.name) || logicalName(r) === b.name))) continue;
      if (!badges.has(r.target)) badges.set(r.target, []);
      badges.get(r.target).push(r);
    }
    return { list, row, at, trunk, upcoming, items, lines, downHeight, newCount, newPartial: truncated && news.some((g) => g.commits.some((h) => at(h).parents.some((p) => !row.has(p)))), seen, acts: allPrs.filter((i) => i.section !== 'wait').length, live: branches.filter((b) => b.shown && b.top === -1), upHeight, extra, showAll, prCount: prs ? allPrs.length : null, openCount: open.length, pushed, merges, badges, laneCount: Math.max(1, laneEnds.length) };
  }

  /** focus: カードを開いている PR の項目。関係のない線を薄くする */
  function svg(m, width, focus) {
    const upH = m.upHeight;
    const off = (b, item = null) => (focus && !b?.trunk && !(item === focus || (b && b === focus.b)) ? 'class="off" ' : '');
    const nowY = HEAD_H + upH + NOW_H / 2;
    const x = (lane) => LEFT + lane * LANE_W;
    const y = (l) => HEAD_H + upH + NOW_H + l.y + l.h / 2;
    const height = HEAD_H + upH + NOW_H + m.downHeight + 12;
    const R = 7;
    const line = (d, color, extra = '') => `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" ${extra}/>`;
    const DASH = 'stroke-dasharray="4 4"';
    let paths = '';
    let nodes = '';

    if (m.trunk) paths += line(`M${x(0)} ${HEAD_H - 8} V${nowY}`, m.trunk.color, `${DASH} opacity=".45"`);
    for (const item of m.items) {
      if (item.kind !== 'pr' && item.kind !== 'branch') continue;
      const { b } = item;
      const color = b ? b.color : '#7d8590';
      const cy = HEAD_H + item.y + ROW_H / 2;
      const turn = cy + 16;
      const dim = off(b, item);
      paths += `<g ${dim}>${line(`M${x(0)} ${cy} H${width - 10}`, color, 'opacity=".4"')}</g>`;
      // 手元に取得していない PR には、つなぐ先のレーンがない
      if (b) paths += line(`M${x(0)} ${cy} V${turn - 7} Q${x(0)} ${turn} ${x(0) + 7} ${turn} H${x(b.lane) - 7} Q${x(b.lane)} ${turn} ${x(b.lane)} ${turn + 7} V${nowY}`, color, dim + DASH);
      nodes += `<circle ${dim}cx="${x(0)}" cy="${cy}" r="4.5" fill="var(--bg)" stroke="${color}" stroke-width="2"/>`;
      nodes += `<circle ${dim}cx="${width - 10}" cy="${cy}" r="3" fill="var(--bg)" stroke="${color}" stroke-width="1.5"/>`;
    }
    nodes += `<circle cx="${LEFT - 24}" cy="${nowY}" r="3" fill="var(--blue)"/>`;
    if (m.trunk) paths += line(`M${x(0)} ${nowY} V${height}`, m.trunk.color, 'opacity=".7"');
    for (const b of m.live) nodes += `<circle ${off(b)}cx="${x(b.lane)}" cy="${nowY}" r="3.5" fill="${b.color}"/>`;

    // 幹以外は、マージや分岐元の行が見えていればそこへつなぐ。見えていなければ、まとめた行の上下で幹につなぐ
    const spans = new Map();
    for (const l of m.lines) {
      if (!l.b) continue;
      if (!spans.has(l.b)) spans.set(l.b, []);
      spans.get(l.b).push(l);
    }
    for (const [b, own] of spans) {
      if (b.trunk) continue;
      const cx = x(b.lane);
      const last = own.at(-1);
      const wt = own[0].hash === 'WT' ? own[0] : null;
      const solid = wt ? own[1] : own[0];
      if (wt) paths += line(`M${cx} ${nowY} V${y(solid || wt)}`, b.color, off(b) + DASH);
      if (!solid) continue;
      if (!wt && b.top === -1) paths += line(`M${cx} ${nowY} V${y(solid)}`, b.color, off(b));
      if (b.merge) {
        const from = x(b.merge.b.lane);
        const my = y(b.merge);
        paths += line(`M${from} ${my} H${cx - Math.sign(cx - from) * R} Q${cx} ${my} ${cx} ${my + R} V${y(solid)}`, b.color, `${off(b)}data-merge="${esc(b.tip)}" `);
      } else if (!wt && b.top !== -1 && solid.merged) {
        const up = y(solid) - ROW_H / 2 + 4;
        paths += line(`M${x(0)} ${up} H${cx - R} Q${cx} ${up} ${cx} ${up + R} V${y(solid)}`, b.color, off(b));
      }
      if (b.loose) {
        paths += line(`M${cx} ${y(solid)} V${y(last)}`, b.color, off(b));
        continue;
      }
      const end = b.fork ? y(b.fork) : y(last) + last.h / 2 - 4;
      const to = x(b.fork ? b.fork.b.lane : 0);
      paths += line(`M${cx} ${y(solid)} V${end - R} Q${cx} ${end} ${cx - Math.sign(cx - to) * R} ${end} H${to}`, b.color, `${off(b)}${b.fork ? `data-fork="${esc(b.fork.hash)}" ` : ''}`);
    }
    for (const l of m.lines) {
      if (l.kind !== 'commit' && l.kind !== 'news') continue;
      const { b } = l;
      const cx = x(b.lane);
      const cy = y(l);
      const c = m.at(l.kind === 'news' ? l.commits[0] : l.hash);
      nodes += `<g ${off(b) || (l.done ? 'class="done"' : '')}>`;
      if (c.hash === 'WT') nodes += `<circle cx="${cx}" cy="${cy}" r="7" fill="var(--bg)" stroke="${b.color}" stroke-width="2" stroke-dasharray="3 2"/>`;
      else if (l.kind === 'commit' && c.parents.length > 1) nodes += `<circle cx="${cx}" cy="${cy}" r="8" fill="${b.color}" stroke="var(--bg)" stroke-width="2"/><path d="M${cx - 3.5} ${cy} l2.5 2.5 l4.5 -5" fill="none" stroke="#0d1117" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
      else if (l.kind === 'commit') nodes += `<circle cx="${cx}" cy="${cy}" r="4.5" fill="${b.color}" stroke="var(--bg)" stroke-width="2"/>`;
      else {
        const text = initials(c.author);
        nodes += `<circle cx="${cx}" cy="${cy}" r="11" fill="${avatarColor(c.author)}" stroke="${b.color}" stroke-width="2"/><text x="${cx}" y="${cy}" dy=".36em" text-anchor="middle" font-size="${text.length > 1 ? 8 : 10}">${esc(text)}</text>`;
      }
      nodes += '</g>';
    }
    return `<svg class="lvm-graph" width="${width}" height="${height}" aria-hidden="true">${paths}${nodes}</svg>`;
  }

  const chip = (b) => (b.name
    ? `<span class="lvm-chip" style="--c:${b.color}"${b.ref ? ` data-refname="${esc(b.ref)}" title="${esc(b.ref)} (右クリックで操作)"` : ' title="統合時の件名から推定したブランチ名"'}>${esc(b.name)}</span>`
    : '<span class="lvm-chip" style="--c:#7d8590">名前の残っていないブランチ</span>');

  const REVIEW = { approved: ['承認済み', 'ok'], changes: ['修正依頼あり', 'warn'], waiting: ['レビュー待ち', ''] };
  const review = (pr) => (REVIEW[pr.review] ? `<span class="${REVIEW[pr.review][1]}">${REVIEW[pr.review][0]}</span>` : '');
  /** チェック結果。c が null なら未取得、total が 0 なら対象なし */
  function checks(c) {
    if (!c || !c.total) return '';
    const plus = c.partial ? '+' : '';
    const title = `成功 ${c.passed} / 失敗 ${c.failed} / 実行中・待機中 ${c.pending}`;
    if (c.failed) return `<span class="lvm-checks bad" title="${title}">✕ ${c.failed}/${c.total}${plus} 失敗</span>`;
    if (c.pending) return `<span class="lvm-checks wait" title="${title}"><i style="--p:${Math.round(c.passed / c.total * 100)}%"></i>チェック中 ${c.passed}/${c.total}${plus}</span>`;
    return `<span class="lvm-checks ok" title="${title}">✓ ${c.passed}/${c.total}${plus}</span>`;
  }

  function prRow(m, { pr, b, section, next }, now) {
    const created = Date.parse(pr.createdAt) / 1000 || 0;
    const sub = [
      `#${pr.id}`, esc(pr.author),
      `<span class="lvm-chip" style="--c:${b ? b.color : '#7d8590'}"${b?.ref ? ` data-refname="${esc(b.ref)}"` : ''} title="${esc(pr.source)}">${esc(pr.source)}</span>${pr.target !== m.trunk?.name ? ` → ${esc(pr.target)}` : ''}`,
      pr.review === 'approved' ? '<span class="ok">承認済み</span>' : '', pr.conflict ? '<span class="bad">競合あり</span>' : '', b || m.row.has(pr.head) ? '' : '<span title="コミットが表示中の履歴にないため、線はつながりません">履歴になし</span>',
    ].filter(Boolean).join('<span>·</span>');
    return `<div class="lvm-up lvm-pr" data-pr="${pr.id}" data-section="${section}"><div class="lvm-time">${created ? timeLabel(created, now) : ''}</div>
      <div class="lvm-main">${avatar(pr.author)}<div class="lvm-text"><div class="lvm-title">${esc(pr.title)}</div><div class="lvm-sub">${sub}</div></div></div>
      <div class="lvm-status">${checks(pr.checks)}<span class="lvm-next ${section}">${esc(next)}</span><button type="button" class="lvm-compare" aria-label="#${pr.id} ${esc(pr.title)} の詳細">詳細</button></div></div>`;
  }

  /** rowClass(c, 含むコミット): 行に付ける追加のクラス。badge(r): タグなどの表示 */
  function render(m, { now = new Date(), rowClass, badge, note = '', openPr = null, prMore = false }) {
    const width = LEFT + (m.laneCount - 1) * LANE_W + 34;
    const since = now.getTime() / 1000 - DAY;
    const people = [...new Set(m.list.filter((c) => c.timestamp > since).map((c) => c.author))];
    const trunkName = m.trunk?.name || '';
    let html = svg(m, width, m.items.find((i) => i.pr && i.pr.id === openPr));
    const hasPrs = m.prCount !== null;
    const dateTime = (ts) => { const d = new Date(ts * 1000); return `${d.getMonth() + 1}/${d.getDate()} ${clock(d)}`; };
    const heading = hasPrs ? 'Pull requests' : trunkName ? `${esc(trunkName)} にまだ入っていないブランチ` : '未統合のブランチ';
    html += `<div class="lvm-head"><div>${trunkName ? `<span class="lvm-trunk" title="${esc(trunkName)}">${esc(trunkName)}</span>` : ''}</div>
      <h3>${heading} <span class="lvm-count">${hasPrs ? `${m.prCount}${prMore ? '+' : ''}` : m.openCount}</span>${m.acts ? `<span class="lvm-count act">要対応 ${m.acts}</span>` : ''}
        ${m.extra ? `<button type="button" class="lv-chip" id="lvMapAll">${m.showAll ? `各 ${UPCOMING_LIMIT} 件まで表示` : `他 ${m.extra} 件も表示`}</button>` : ''}</h3>
      <div class="lvm-people" title="${esc(people.join(', '))}">${people.slice(0, 5).map(avatar).join('')}<span>24時間以内にコミット: ${people.length}人</span></div></div>`;
    for (const item of m.items) {
      const { b } = item;
      if (item.kind === 'note') { html += `<div class="lvm-note">${note}</div>`; continue; }
      if (item.kind === 'section') { html += `<div class="lvm-note lvm-section ${item.act ? 'act' : ''}"><b>${esc(item.title)}</b> <span class="lvm-count">${item.count}</span></div>`; continue; }
      if (item.kind === 'group') { html += `<div class="lvm-note"><b>PR のないブランチ</b> <span class="lvm-count">${item.count}</span></div>`; continue; }
      if (item.kind === 'pr') { html += prRow(m, item, now); continue; }
      const tip = m.list[m.row.get(b.tip)];
      html += `<div class="lvm-up" data-tip="${esc(b.tip)}"><div class="lvm-time">${timeLabel(tip.timestamp, now)}</div>
        <div class="lvm-main">${avatar(tip.author)}<div class="lvm-text"><div class="lvm-title"><span data-refname="${esc(b.ref)}" title="${esc(b.ref)} (右クリックで操作)">${esc(b.name)}</span></div>
          <div class="lvm-sub">${esc(tip.author)} · ${b.ahead}${b.aheadPartial ? ' 以上の' : ' '}コミット · ${ago(tip.timestamp, now)}</div></div></div>
        <div class="lvm-status">${trunkName ? `<button type="button" class="lvm-compare" data-compare="${esc(b.ref)}" aria-label="${esc(b.name)} を ${esc(trunkName)} と比較">比較</button>` : ''}</div></div>`;
    }
    html += `<div class="lvm-now"><span id="lvMapNow">${clock(now)}</span></div>`;
    for (const l of m.lines) {
      const { b } = l;
      if (l.kind === 'since') {
        html += `<div class="lvm-note lvm-since"><b>${m.seen ? '前回の確認からの動き' : `直近 ${RECENT_DAYS} 日の動き`}</b>
          <span class="lvm-count">${m.newCount}${m.newPartial ? '+' : ''} コミット</span>
          ${m.newCount ? '<button type="button" class="lv-chip" id="lvMapSeen" title="ここまでに線を引き、次から増えた分と分けて表示します">確認済みにする</button>' : ''}
          <button type="button" class="lv-chip" id="lvMapHistory">すべての履歴を見る</button></div>`;
        continue;
      }
      if (l.kind === 'none') { html += '<div class="lvm-note lvm-none">新しい動きはありません</div>'; continue; }
      if (l.kind === 'seen') {
        html += `<div class="lvm-note lvm-seen"><span>ここまで確認済み (${dateTime(m.seen.at)})</span><button type="button" class="lv-chip" id="lvMapUnseen" title="1つ前の確認の時点に戻します">元に戻す</button></div>`;
        continue;
      }
      if (l.kind === 'more') { html += `<div class="lvm-note">ほかに ${l.count} 件あります。「すべての履歴を見る」で確認できます</div>`; continue; }
      if (l.kind === 'news') {
        const first = m.at(l.commits[0]);
        const authors = [...new Set(l.commits.map((h) => m.at(h).author))];
        const merges = b.trunk ? l.commits.filter((h) => m.at(h).parents.length > 1).length : 0;
        const unpushed = m.pushed ? l.commits.filter((h) => !m.pushed.has(h)).length : 0;
        html += `<div class="lvm-news ${l.done ? 'done' : ''} ${rowClass(first, l.commits)}" data-news="${esc(l.key)}"><div class="lvm-time">${timeLabel(first.timestamp, now)}</div>
          <div class="lvm-text"><div class="lvm-title">${chip(b)} <span class="subj">${esc(first.subject)}</span></div>
            <div class="lvm-sub"><span>${l.commits.length} コミット${merges ? ` (マージ ${merges})` : ''} · ${esc(authors.slice(0, 3).join('、'))}${authors.length > 3 ? ` ほか ${authors.length - 3} 人` : ''} · ${ago(first.timestamp, now)}</span></div></div>
          <div class="lvm-status">${unpushed ? `<span class="unpushed">↑ 未Push ${unpushed}</span>` : ''}${l.merged ? '<span>✓ マージ済み</span>' : ''}<button type="button" class="lvm-toggle" aria-expanded="${l.open}" aria-label="${esc(b.name || '名前の残っていないブランチ')} のコミットを${l.open ? '閉じる' : '開く'}">${l.open ? '▾' : '▸'}</button></div></div>`;
        continue;
      }
      const c = m.at(l.hash);
      const wt = c.hash === 'WT';
      const status = wt ? '編集中' : c.parents.length > 1 ? '✓ マージ' : m.pushed && !m.pushed.has(c.hash) ? '<span class="unpushed">↑ 未Push</span>' : '';
      html += `<div class="lv-row lvm-row ${wt ? 'wt' : ''} ${l.done ? 'done' : ''} ${rowClass(c)}" data-hash="${esc(c.hash)}"><div class="lvm-time">${wt ? '' : timeLabel(c.timestamp, now)}</div>
        <div class="lvm-text"><div class="lvm-title">${(m.badges.get(c.hash) || []).map(badge).join('')}<span class="subj">${esc(c.subject)}</span></div>
          <div class="lvm-sub">${wt ? chip(b) : `<span>${esc(c.author)} · ${ago(c.timestamp, now)}</span>`}</div></div>
        <div class="lvm-status">${status}</div></div>`;
    }
    return { html, width };
  }

  global.SideGitLogMap = { build, render, avatar, ago, clock, checks, review };
})(window);
