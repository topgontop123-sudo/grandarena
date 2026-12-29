/* GrandArena chess engine: rules, evaluation, search. No DOM code here. */
(function (root) {
  'use strict';

  const FILES = 'abcdefgh';
  const GLYPH = { K: '\u265A', Q: '\u265B', R: '\u265C', B: '\u265D', N: '\u265E', P: '\u265F' };
  const VAL = { P: 100, N: 320, B: 330, R: 500, Q: 900, K: 20000 };

  const PST = {
    P: [
      0, 0, 0, 0, 0, 0, 0, 0,
      50, 50, 50, 50, 50, 50, 50, 50,
      10, 10, 20, 30, 30, 20, 10, 10,
      5, 5, 10, 25, 25, 10, 5, 5,
      0, 0, 0, 20, 20, 0, 0, 0,
      5, -5, -10, 0, 0, -10, -5, 5,
      5, 10, 10, -20, -20, 10, 10, 5,
      0, 0, 0, 0, 0, 0, 0, 0
    ],
    N: [
      -50, -40, -30, -30, -30, -30, -40, -50,
      -40, -20, 0, 0, 0, 0, -20, -40,
      -30, 0, 10, 15, 15, 10, 0, -30,
      -30, 5, 15, 20, 20, 15, 5, -30,
      -30, 0, 15, 20, 20, 15, 0, -30,
      -30, 5, 10, 15, 15, 10, 5, -30,
      -40, -20, 0, 5, 5, 0, -20, -40,
      -50, -40, -30, -30, -30, -30, -40, -50
    ],
    B: [
      -20, -10, -10, -10, -10, -10, -10, -20,
      -10, 0, 0, 0, 0, 0, 0, -10,
      -10, 0, 5, 10, 10, 5, 0, -10,
      -10, 5, 5, 10, 10, 5, 5, -10,
      -10, 0, 10, 10, 10, 10, 0, -10,
      -10, 10, 10, 10, 10, 10, 10, -10,
      -10, 5, 0, 0, 0, 0, 5, -10,
      -20, -10, -10, -10, -10, -10, -10, -20
    ],
    R: [
      0, 0, 0, 0, 0, 0, 0, 0,
      5, 10, 10, 10, 10, 10, 10, 5,
      -5, 0, 0, 0, 0, 0, 0, -5,
      -5, 0, 0, 0, 0, 0, 0, -5,
      -5, 0, 0, 0, 0, 0, 0, -5,
      -5, 0, 0, 0, 0, 0, 0, -5,
      -5, 0, 0, 0, 0, 0, 0, -5,
      0, 0, 0, 5, 5, 0, 0, 0
    ],
    Q: [
      -20, -10, -10, -5, -5, -10, -10, -20,
      -10, 0, 0, 0, 0, 0, 0, -10,
      -10, 0, 5, 5, 5, 5, 0, -10,
      -5, 0, 5, 5, 5, 5, 0, -5,
      0, 0, 5, 5, 5, 5, 0, -5,
      -10, 5, 5, 5, 5, 5, 0, -10,
      -10, 0, 5, 0, 0, 0, 0, -10,
      -20, -10, -10, -5, -5, -10, -10, -20
    ],
    K: [
      -30, -40, -40, -50, -50, -40, -40, -30,
      -30, -40, -40, -50, -50, -40, -40, -30,
      -30, -40, -40, -50, -50, -40, -40, -30,
      -30, -40, -40, -50, -50, -40, -40, -30,
      -20, -30, -30, -40, -40, -30, -30, -20,
      -10, -20, -20, -20, -20, -20, -20, -10,
      20, 20, 0, 0, 0, 0, 20, 20,
      20, 30, 10, 0, 0, 10, 30, 20
    ]
  };

  const KNIGHT = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const KING = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
  const DIAG = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const ORTHO = [[-1, 0], [1, 0], [0, -1], [0, 1]];

  const idx = (r, c) => r * 8 + c;
  const rowOf = i => i >> 3;
  const colOf = i => i & 7;
  const inb = (r, c) => r >= 0 && r < 8 && c >= 0 && c < 8;
  const sqName = i => FILES[i & 7] + (8 - (i >> 3));
  const isWhite = p => p === p.toUpperCase();

  function initialState() {
    const board = new Array(64).fill('');
    const back = ['r', 'n', 'b', 'q', 'k', 'b', 'n', 'r'];
    for (let c = 0; c < 8; c++) {
      board[c] = back[c];
      board[8 + c] = 'p';
      board[48 + c] = 'P';
      board[56 + c] = back[c].toUpperCase();
    }
    return { board, turn: 'w', castle: { wK: true, wQ: true, bK: true, bQ: true }, ep: -1, half: 0, full: 1 };
  }

  function parseFEN(fen) {
    const parts = String(fen).trim().split(/\s+/);
    const board = new Array(64).fill('');
    let i = 0;
    for (const ch of parts[0]) {
      if (ch === '/') continue;
      if (ch >= '1' && ch <= '8') { i += Number(ch); continue; }
      board[i++] = ch;
    }
    const turn = parts[1] === 'b' ? 'b' : 'w';
    const cr = parts[2] || '-';
    const castle = { wK: cr.includes('K'), wQ: cr.includes('Q'), bK: cr.includes('k'), bQ: cr.includes('q') };
    let ep = -1;
    if (parts[3] && parts[3] !== '-') ep = idx(8 - Number(parts[3][1]), FILES.indexOf(parts[3][0]));
    return { board, turn, castle, ep, half: Number(parts[4] || 0), full: Number(parts[5] || 1) };
  }

  // Is square i attacked by side "by" ('w' or 'b')?
  function attacked(st, i, by) {
    const b = st.board, r = rowOf(i), c = colOf(i);
    const pawnChar = by === 'w' ? 'P' : 'p';
    const pr = by === 'w' ? r + 1 : r - 1;
    if (pr >= 0 && pr < 8) {
      for (const dc of [-1, 1]) {
        const cc = c + dc;
        if (cc >= 0 && cc < 8 && b[idx(pr, cc)] === pawnChar) return true;
      }
    }
    const kn = by === 'w' ? 'N' : 'n';
    for (const [dr, dc] of KNIGHT) {
      const rr = r + dr, cc = c + dc;
      if (inb(rr, cc) && b[idx(rr, cc)] === kn) return true;
    }
    const kg = by === 'w' ? 'K' : 'k';
    for (const [dr, dc] of KING) {
      const rr = r + dr, cc = c + dc;
      if (inb(rr, cc) && b[idx(rr, cc)] === kg) return true;
    }
    const ray = (dirs, chars) => {
      for (const [dr, dc] of dirs) {
        let rr = r + dr, cc = c + dc;
        while (inb(rr, cc)) {
          const p = b[idx(rr, cc)];
          if (p) { if (chars.indexOf(p) >= 0) return true; break; }
          rr += dr; cc += dc;
        }
      }
      return false;
    };
    if (ray(ORTHO, by === 'w' ? 'RQ' : 'rq')) return true;
    if (ray(DIAG, by === 'w' ? 'BQ' : 'bq')) return true;
    return false;
  }

  function inCheck(st, color) {
    const k = st.board.indexOf(color === 'w' ? 'K' : 'k');
    if (k < 0) return false;
    return attacked(st, k, color === 'w' ? 'b' : 'w');
  }

  function pseudoMoves(st, color) {
    const b = st.board;
    const moves = [];
    const own = p => p && (isWhite(p) ? 'w' : 'b') === color;
    const opp = p => p && (isWhite(p) ? 'w' : 'b') !== color;
    const addPawn = (from, to, promo) => {
      if (promo) {
        for (const pc of ['Q', 'R', 'B', 'N']) moves.push({ from, to, promo: pc });
      } else moves.push({ from, to });
    };
    for (let i = 0; i < 64; i++) {
      const p = b[i];
      if (!p || !own(p)) continue;
      const r = rowOf(i), c = colOf(i), t = p.toUpperCase();
      if (t === 'P') {
        const dir = color === 'w' ? -1 : 1;
        const startRow = color === 'w' ? 6 : 1;
        const promoRow = color === 'w' ? 0 : 7;
        const r1 = r + dir;
        if (r1 >= 0 && r1 < 8 && !b[idx(r1, c)]) {
          addPawn(i, idx(r1, c), r1 === promoRow);
          const r2 = r + 2 * dir;
          if (r === startRow && !b[idx(r2, c)]) moves.push({ from: i, to: idx(r2, c) });
        }
        for (const dc of [-1, 1]) {
          const cc = c + dc;
          if (!inb(r1, cc)) continue;
          const j = idx(r1, cc);
          if (opp(b[j])) addPawn(i, j, r1 === promoRow);
          else if (!b[j] && j === st.ep) moves.push({ from: i, to: j, flag: 'ep' });
        }
      } else if (t === 'N' || t === 'K') {
        const dirs = t === 'N' ? KNIGHT : KING;
        for (const [dr, dc] of dirs) {
          const rr = r + dr, cc = c + dc;
          if (!inb(rr, cc)) continue;
          const j = idx(rr, cc);
          if (!own(b[j])) moves.push({ from: i, to: j });
        }
      } else {
        const dirs = t === 'B' ? DIAG : t === 'R' ? ORTHO : DIAG.concat(ORTHO);
        for (const [dr, dc] of dirs) {
          let rr = r + dr, cc = c + dc;
          while (inb(rr, cc)) {
            const j = idx(rr, cc);
            if (own(b[j])) break;
            moves.push({ from: i, to: j });
            if (opp(b[j])) break;
            rr += dr; cc += dc;
          }
        }
      }
    }
    // Castling
    const oppC = color === 'w' ? 'b' : 'w';
    if (color === 'w') {
      if (st.castle.wK && b[60] === 'K' && b[63] === 'R' && !b[61] && !b[62] &&
          !attacked(st, 60, oppC) && !attacked(st, 61, oppC) && !attacked(st, 62, oppC))
        moves.push({ from: 60, to: 62, flag: 'castleK' });
      if (st.castle.wQ && b[60] === 'K' && b[56] === 'R' && !b[57] && !b[58] && !b[59] &&
          !attacked(st, 60, oppC) && !attacked(st, 59, oppC) && !attacked(st, 58, oppC))
        moves.push({ from: 60, to: 58, flag: 'castleQ' });
    } else {
      if (st.castle.bK && b[4] === 'k' && b[7] === 'r' && !b[5] && !b[6] &&
          !attacked(st, 4, oppC) && !attacked(st, 5, oppC) && !attacked(st, 6, oppC))
        moves.push({ from: 4, to: 6, flag: 'castleK' });
      if (st.castle.bQ && b[4] === 'k' && b[0] === 'r' && !b[1] && !b[2] && !b[3] &&
          !attacked(st, 4, oppC) && !attacked(st, 3, oppC) && !attacked(st, 2, oppC))
        moves.push({ from: 4, to: 2, flag: 'castleQ' });
    }
    return moves;
  }

  function capturedOf(st, m) {
    if (m && m.flag === 'ep') return st.board[idx(rowOf(m.from), colOf(m.to))] || null;
    return (m && st.board[m.to]) || null;
  }

  function makeMove(st, m) {
    const b = st.board.slice();
    const p = b[m.from];
    const color = isWhite(p) ? 'w' : 'b';
    const r = rowOf(m.from);
    const t = p.toUpperCase();
    let captured = null;
    if (m.flag === 'ep') {
      const capIdx = idx(rowOf(m.from), colOf(m.to));
      captured = b[capIdx];
      b[capIdx] = '';
    } else if (b[m.to]) {
      captured = b[m.to];
    }
    b[m.from] = '';
    b[m.to] = m.promo ? (color === 'w' ? m.promo : m.promo.toLowerCase()) : p;
    if (m.flag === 'castleK') { b[idx(r, 5)] = b[idx(r, 7)]; b[idx(r, 7)] = ''; }
    if (m.flag === 'castleQ') { b[idx(r, 3)] = b[idx(r, 0)]; b[idx(r, 0)] = ''; }

    const castle = { wK: st.castle.wK, wQ: st.castle.wQ, bK: st.castle.bK, bQ: st.castle.bQ };
    if (t === 'K') {
      if (color === 'w') { castle.wK = false; castle.wQ = false; }
      else { castle.bK = false; castle.bQ = false; }
    }
    if (m.from === 63 || m.to === 63) castle.wK = false;
    if (m.from === 56 || m.to === 56) castle.wQ = false;
    if (m.from === 7 || m.to === 7) castle.bK = false;
    if (m.from === 0 || m.to === 0) castle.bQ = false;

    let ep = -1;
    if (t === 'P' && Math.abs(rowOf(m.to) - rowOf(m.from)) === 2)
      ep = idx((rowOf(m.to) + rowOf(m.from)) / 2, colOf(m.from));

    return {
      board: b,
      turn: color === 'w' ? 'b' : 'w',
      castle, ep,
      half: (t === 'P' || captured) ? 0 : st.half + 1,
      full: st.full + (color === 'b' ? 1 : 0),
      captured: captured || null
    };
  }

  function legalMoves(st, color) {
    const res = [];
    for (const m of pseudoMoves(st, color)) {
      const ns = makeMove(st, m);
      if (!inCheck(ns, color)) res.push(m);
    }
    return res;
  }

  function evaluate(st) {
    const b = st.board;
    let score = 0;
    for (let i = 0; i < 64; i++) {
      const p = b[i];
      if (!p) continue;
      const white = isWhite(p);
      const t = p.toUpperCase();
      const v = VAL[t] + PST[t][white ? i : (i ^ 56)];
      score += white ? v : -v;
    }
    return st.turn === 'w' ? score : -score;
  }

  function orderMoves(st, moves) {
    const b = st.board;
    const scored = moves.map(m => {
      let s = 0;
      const cap = m.flag === 'ep' ? 'P' : b[m.to];
      if (cap) s += 10 * VAL[cap.toUpperCase()] - VAL[b[m.from].toUpperCase()];
      if (m.promo) s += 800;
      return [m, s];
    });
    scored.sort((a, b) => b[1] - a[1]);
    return scored.map(x => x[0]);
  }

  function quiesce(st, alpha, beta, qd) {
    const stand = evaluate(st);
    if (qd >= 4) return stand;
    if (stand >= beta) return beta;
    if (stand > alpha) alpha = stand;
    const caps = orderMoves(st, legalMoves(st, st.turn).filter(m => m.flag === 'ep' || st.board[m.to] || m.promo));
    for (const m of caps) {
      const s = -quiesce(makeMove(st, m), -beta, -alpha, qd + 1);
      if (s >= beta) return beta;
      if (s > alpha) alpha = s;
    }
    return alpha;
  }

  function negamax(st, depth, alpha, beta, ply) {
    if (depth <= 0) return quiesce(st, alpha, beta, 0);
    const moves = legalMoves(st, st.turn);
    if (moves.length === 0) return inCheck(st, st.turn) ? -99000 + ply : 0;
    let best = -Infinity;
    for (const m of orderMoves(st, moves)) {
      const s = -negamax(makeMove(st, m), depth - 1, -beta, -alpha, ply + 1);
      if (s > best) best = s;
      if (s > alpha) alpha = s;
      if (alpha >= beta) break;
    }
    return best;
  }

  // True while most big pieces still sit on their starting squares (the opening).
  function inOpening(st) {
    const b = st.board;
    const back = ['r', 'n', 'b', 'q', 'k', 'b', 'n', 'r'];
    let home = 0;
    for (let c = 0; c < 8; c++) {
      if (b[c] === back[c]) home++;
      if (b[56 + c] === back[c].toUpperCase()) home++;
    }
    return home >= 10;
  }

  // depth 1 = easy, 2 = medium, 3 = hard
  function findBestMove(st, depth, randomize) {
    const moves = legalMoves(st, st.turn);
    if (!moves.length) return null;
    if (randomize && Math.random() < 0.3) return moves[Math.floor(Math.random() * moves.length)];
    const ordered = orderMoves(st, moves);
    let best = null, bestScore = -Infinity, alpha = -Infinity;
    const scored = [];
    for (const m of ordered) {
      const s = -negamax(makeMove(st, m), depth - 1, -Infinity, -alpha, 1);
      scored.push([m, s]);
      if (s > bestScore) { bestScore = s; best = m; }
      if (s > alpha) alpha = s;
    }
    // In the opening, pick between several good moves so the bot does not always play the same line.
    if (!randomize && inOpening(st)) {
      const margin = depth >= 3 ? 20 : 25;
      const goodOpeningMove = (m) => {
        const p = st.board[m.from].toUpperCase();
        if (m.flag === 'castleK' || m.flag === 'castleQ') return true;
        if (p === 'P') { const c = colOf(m.from); return c >= 2 && c <= 5; }
        if (p === 'N' || p === 'B') { const c = colOf(m.to); return c >= 2 && c <= 5; }
        return false;
      };
      const pool = scored.filter(x => x[1] >= bestScore - margin && goodOpeningMove(x[0]));
      if (pool.length > 1) return pool[Math.floor(Math.random() * pool.length)][0];
    }
    return best;
  }

  function moveToNotation(st, m) {
    if (m.flag === 'castleK') return 'O-O';
    if (m.flag === 'castleQ') return 'O-O-O';
    const p = st.board[m.from];
    const t = p.toUpperCase();
    let s = '';
    if (t === 'P') {
      if (st.board[m.to] || m.flag === 'ep') s += FILES[colOf(m.from)] + 'x';
      s += sqName(m.to);
      if (m.promo) s += '=' + m.promo;
    } else {
      s += t + (st.board[m.to] ? 'x' : '') + sqName(m.to);
    }
    const ns = makeMove(st, m);
    if (inCheck(ns, ns.turn)) s += legalMoves(ns, ns.turn).length === 0 ? '#' : '+';
    return s;
  }

  root.Chess = {
    FILES, GLYPH, VAL, idx, rowOf, colOf, sqName, isWhite,
    initialState, parseFEN, attacked, inCheck, pseudoMoves, legalMoves,
    makeMove, capturedOf, evaluate, findBestMove, negamax, quiesce, moveToNotation
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
