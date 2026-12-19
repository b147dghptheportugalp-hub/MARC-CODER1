/* Chess AI: alpha-beta search engine with 6 difficulty levels.
   Works in the browser, in a Web Worker and in Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./chess-engine.js'));
  else root.ChessAI = factory(root.ChessEngine);
})(typeof self !== 'undefined' ? self : this, function (E) {
  'use strict';
  const { WHITE, BLACK, P, N, B, R, Q, K } = E;
  const INF = 32000, MATE = 30000, MAXPLY = 64;

  const LEVELS = {
    1: { name: 'Rookie',   desc: 'Plays almost at random. Great for learning.',            random: true },
    2: { name: 'Casual',   desc: 'Looks 1 move ahead and still blunders often.',           depth: 1,  time: 300,  noise: 90, blunder: 0.2, bits: 14 },
    3: { name: 'Club',     desc: 'Looks 2 moves ahead. Spots simple tactics.',             depth: 2,  time: 700,  noise: 30, blunder: 0.04, bits: 16 },
    4: { name: 'Advanced', desc: 'Searches ~4-5 moves deep with solid positional play.',   depth: 5,  time: 1500, bits: 18, jitter: true },
    5: { name: 'Expert',   desc: 'Deep iterative search (~6-8 moves). Punishes mistakes.', depth: 9,  time: 4000, bits: 20, jitter: true },
    6: { name: 'Master',   desc: 'Maximum strength: deepest search, longest thinking.',    depth: 30, time: 9000, bits: 22, jitter: true }
  };

  // ---------- evaluation (tapered piece-square tables) ----------
  const VAL = [0, 100, 320, 330, 500, 900, 0];
  const PH = [0, 0, 1, 1, 2, 4, 0];
  const PST = [null,
    [ 0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10, 5,5,10,25,25,10,5,5,
      0,0,0,20,20,0,0,0, 5,-5,-10,0,0,-10,-5,5, 5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0 ],
    [ -50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30,
      -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30, -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50 ],
    [ -20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10,
      -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10, -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20 ],
    [ 0,0,0,0,0,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5,
      -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0 ],
    [ -20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5,
      0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20 ]
  ];
  const KMG = [ -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30, -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10,
    20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20 ];
  const KEG = [ -50,-40,-30,-20,-20,-30,-40,-50, -30,-20,-10,0,0,-10,-20,-30, -30,-10,20,30,30,20,-10,-30,
    -30,-10,30,40,40,30,-10,-30, -30,-10,30,40,40,30,-10,-30, -30,-10,20,30,30,20,-10,-30,
    -30,-30,0,0,0,0,-30,-30, -50,-30,-30,-30,-30,-30,-30,-50 ];
  const PASSED = [0, 0, 10, 20, 35, 60, 100, 0];

  const wCnt = new Int8Array(8), bCnt = new Int8Array(8), wMax = new Int8Array(8), bMin = new Int8Array(8);
  const wPawns = [], bPawns = [];

  // returns score from the side-to-move's point of view
  function evaluate(pos) {
    const sq = pos.sq;
    let score = 0, phase = 0, wB = 0, bB = 0, wk = 0, bk = 0;
    wCnt.fill(0); bCnt.fill(0); wMax.fill(-1); bMin.fill(8);
    wPawns.length = 0; bPawns.length = 0;
    for (let s = 0; s < 64; s++) {
      const p = sq[s];
      if (!p) continue;
      if (p > 0) {
        if (p === K) { wk = s; continue; }
        score += VAL[p] + PST[p][s]; phase += PH[p];
        if (p === B) wB++;
        else if (p === P) { const f = s & 7, r = s >> 3; wCnt[f]++; if (r > wMax[f]) wMax[f] = r; wPawns.push(s); }
      } else {
        const t = -p;
        if (t === K) { bk = s; continue; }
        score -= VAL[t] + PST[t][s ^ 56]; phase += PH[t];
        if (t === B) bB++;
        else if (t === P) { const f = s & 7, r = s >> 3; bCnt[f]++; if (r < bMin[f]) bMin[f] = r; bPawns.push(s); }
      }
    }
    if (wB >= 2) score += 30;
    if (bB >= 2) score -= 30;
    for (let f = 0; f < 8; f++) {
      if (wCnt[f] > 1) score -= 12 * (wCnt[f] - 1);
      if (bCnt[f] > 1) score += 12 * (bCnt[f] - 1);
    }
    for (let i = 0; i < wPawns.length; i++) {
      const s = wPawns[i], f = s & 7, r = s >> 3;
      let passed = true;
      for (let g = Math.max(0, f - 1); g <= Math.min(7, f + 1); g++) if (bMin[g] < r) { passed = false; break; }
      if (passed) score += PASSED[6 - r];
      if (!(f > 0 && wCnt[f - 1]) && !(f < 7 && wCnt[f + 1])) score -= 10; // isolated
    }
    for (let i = 0; i < bPawns.length; i++) {
      const s = bPawns[i], f = s & 7, r = s >> 3;
      let passed = true;
      for (let g = Math.max(0, f - 1); g <= Math.min(7, f + 1); g++) if (wMax[g] > r) { passed = false; break; }
      if (passed) score -= PASSED[r - 1];
      if (!(f > 0 && bCnt[f - 1]) && !(f < 7 && bCnt[f + 1])) score += 10;
    }
    if (phase > 24) phase = 24;
    score += Math.round((KMG[wk] * phase + KEG[wk] * (24 - phase)) / 24);
    score -= Math.round((KMG[bk ^ 56] * phase + KEG[bk ^ 56] * (24 - phase)) / 24);
    score += 8; // tempo (white-relative sign handled below)
    return pos.turn === WHITE ? score : -score;
  }

  function hasNonPawn(pos, color) {
    const sg = color === WHITE ? 1 : -1;
    for (let s = 0; s < 64; s++) { const p = pos.sq[s] * sg; if (p >= N && p <= Q) return true; }
    return false;
  }

  // ---------- search ----------
  class Searcher {
    constructor(bits) {
      this.size = 1 << bits; this.mask = this.size - 1;
      this.tKey = new Int32Array(this.size); this.tMove = new Int32Array(this.size);
      this.tScore = new Int16Array(this.size); this.tDepth = new Int8Array(this.size); this.tFlag = new Int8Array(this.size);
      this.killers = new Int32Array(MAXPLY * 2 + 4);
      this.history = new Int32Array(2 * 4096);
      this.scoreBuf = Array.from({ length: MAXPLY + 2 }, () => new Int32Array(256));
      this.jit = 0;
    }
    clear() { this.tFlag.fill(0); this.history.fill(0); }

    ev() {
      const pos = this.pos, v = evaluate(pos);
      if (!this.jit) return v;
      const j = ((pos.lo ^ this.jit) & 7) - 3;
      return v + (pos.turn === WHITE ? j : -j);
    }

    scoreMoves(moves, scores, ttMove, ply, us, quiet) {
      const sq = this.pos.sq, k0 = this.killers[ply * 2], k1 = this.killers[ply * 2 + 1];
      for (let i = 0; i < moves.length; i++) {
        const m = moves[i], to = (m >> 6) & 63, promo = (m >> 12) & 7, flag = (m >> 15) & 7, victim = sq[to];
        let s;
        if (m === ttMove) s = 10000000;
        else if (promo) s = 1200000 + promo;
        else if (victim || flag === 1) {
          const v = flag === 1 ? 1 : Math.abs(victim);
          s = 1000000 + v * 16 - Math.abs(sq[m & 63]);
        } else if (!quiet) s = 0;
        else if (m === k0) s = 800000;
        else if (m === k1) s = 700000;
        else s = this.history[us * 4096 + (m & 63) * 64 + to];
        scores[i] = s;
      }
    }

    qsearch(alpha, beta, ply) {
      if ((++this.nodes & 1023) === 0 && Date.now() > this.deadline) this.stop = true;
      if (this.stop) return 0;
      const pos = this.pos, stand = this.ev();
      if (ply >= MAXPLY - 1 || stand >= beta) return stand;
      if (stand > alpha) alpha = stand;
      const moves = pos.gen(true), scores = this.scoreBuf[ply];
      this.scoreMoves(moves, scores, 0, ply, pos.turn, false);
      const us = pos.turn, sq = pos.sq;
      for (let i = 0; i < moves.length; i++) {
        let b = i;
        for (let j = i + 1; j < moves.length; j++) if (scores[j] > scores[b]) b = j;
        if (b !== i) { const tm = moves[i]; moves[i] = moves[b]; moves[b] = tm; const ts = scores[i]; scores[i] = scores[b]; scores[b] = ts; }
        const m = moves[i], promo = (m >> 12) & 7;
        if (!promo) {
          const victim = Math.abs(sq[(m >> 6) & 63]) || 1;
          if (stand + VAL[victim] + 200 < alpha) continue; // delta pruning
        }
        pos.make(m);
        if (pos.inCheck(us)) { pos.unmake(); continue; }
        const score = -this.qsearch(-beta, -alpha, ply + 1);
        pos.unmake();
        if (this.stop) return 0;
        if (score >= beta) return score;
        if (score > alpha) alpha = score;
      }
      return alpha;
    }

    negamax(depth, alpha, beta, ply, allowNull) {
      if ((++this.nodes & 1023) === 0 && Date.now() > this.deadline) this.stop = true;
      if (this.stop) return 0;
      const pos = this.pos, us = pos.turn;
      if (ply > 0 && (pos.half >= 100 || pos.repCount() >= 2)) return 0;
      const inChk = pos.inCheck(us);
      if (inChk) depth++;
      if (depth <= 0) return this.qsearch(alpha, beta, ply);
      if (ply >= MAXPLY - 1) return this.ev();

      const pv = beta - alpha > 1, idx = pos.lo & this.mask;
      let ttMove = 0;
      if (this.tFlag[idx] !== 0 && this.tKey[idx] === pos.hi) {
        ttMove = this.tMove[idx];
        if (!pv && ply > 0 && this.tDepth[idx] >= depth) {
          let s = this.tScore[idx];
          if (s > MATE - MAXPLY) s -= ply; else if (s < -MATE + MAXPLY) s += ply;
          const f = this.tFlag[idx];
          if (f === 1 || (f === 2 && s >= beta) || (f === 3 && s <= alpha)) return s;
        }
      }
      if (ply === 0 && this.rootMove) ttMove = this.rootMove;

      let staticEval = -INF;
      if (!pv && !inChk) {
        staticEval = this.ev();
        if (depth <= 3 && staticEval - 110 * depth >= beta && beta > -MATE + MAXPLY) return staticEval - 110 * depth;
        if (allowNull && depth >= 3 && staticEval >= beta && hasNonPawn(pos, us)) {
          pos.makeNull();
          const sc = -this.negamax(depth - 1 - (depth > 6 ? 3 : 2), -beta, -beta + 1, ply + 1, false);
          pos.unmakeNull();
          if (this.stop) return 0;
          if (sc >= beta) return sc >= MATE - MAXPLY ? beta : sc;
        }
      }

      const moves = pos.gen(false), scores = this.scoreBuf[ply];
      this.scoreMoves(moves, scores, ttMove, ply, us, true);
      const alphaOrig = alpha, sq = pos.sq;
      let best = -INF, bestMove = 0, legal = 0;
      for (let i = 0; i < moves.length; i++) {
        let b = i;
        for (let j = i + 1; j < moves.length; j++) if (scores[j] > scores[b]) b = j;
        if (b !== i) { const tm = moves[i]; moves[i] = moves[b]; moves[b] = tm; const ts = scores[i]; scores[i] = scores[b]; scores[b] = ts; }
        const m = moves[i], to = (m >> 6) & 63, promo = (m >> 12) & 7, flag = (m >> 15) & 7;
        const isCap = sq[to] !== 0 || flag === 1, quiet = !isCap && !promo;
        pos.make(m);
        if (pos.inCheck(us)) { pos.unmake(); continue; }
        legal++;
        let score;
        const givesCheck = (quiet && legal > 1 && !inChk) ? pos.inCheck(pos.turn) : false;
        if (!pv && quiet && !inChk && !givesCheck && legal > 1 && depth <= 2 && staticEval > -INF &&
            staticEval + 140 * depth <= alpha) { pos.unmake(); continue; } // futility
        if (legal === 1) {
          score = -this.negamax(depth - 1, -beta, -alpha, ply + 1, true);
        } else {
          let red = 0;
          if (depth >= 3 && legal >= 4 && quiet && !inChk && !givesCheck) {
            red = 1 + (legal >= 8 ? 1 : 0) + (depth >= 6 && legal >= 14 ? 1 : 0);
            if (red > depth - 2) red = depth - 2;
          }
          score = -this.negamax(depth - 1 - red, -alpha - 1, -alpha, ply + 1, true);
          if (score > alpha && red > 0) score = -this.negamax(depth - 1, -alpha - 1, -alpha, ply + 1, true);
          if (score > alpha && score < beta) score = -this.negamax(depth - 1, -beta, -alpha, ply + 1, true);
        }
        pos.unmake();
        if (this.stop) return 0;
        if (score > best) {
          best = score; bestMove = m;
          if (ply === 0) { this.rootMove = m; this.rootScore = score; }
          if (score > alpha) alpha = score;
          if (alpha >= beta) {
            if (quiet) {
              if (this.killers[ply * 2] !== m) { this.killers[ply * 2 + 1] = this.killers[ply * 2]; this.killers[ply * 2] = m; }
              const h = us * 4096 + (m & 63) * 64 + to;
              this.history[h] = Math.min(600000, this.history[h] + depth * depth);
            }
            break;
          }
        }
      }
      if (legal === 0) return inChk ? -MATE + ply : 0;
      let ts = best;
      if (ts > MATE - MAXPLY) ts += ply; else if (ts < -MATE + MAXPLY) ts -= ply;
      this.tKey[idx] = pos.hi; this.tMove[idx] = bestMove; this.tScore[idx] = ts; this.tDepth[idx] = depth;
      this.tFlag[idx] = best >= beta ? 2 : (best > alphaOrig ? 1 : 3);
      return best;
    }

    begin(pos, ms, jitter) {
      this.pos = pos; this.nodes = 0; this.stop = false; this.deadline = Date.now() + ms;
      this.rootMove = 0; this.rootScore = 0; this.killers.fill(0);
      this.jit = jitter ? ((Math.random() * 0x7fffffff) | 1) : 0;
    }

    iterate(pos, cfg, ms, legal) {
      this.begin(pos, ms, cfg.jitter);
      const t0 = Date.now();
      let best = legal[0], bestScore = 0, reached = 0;
      for (let d = 1; d <= cfg.depth; d++) {
        const score = this.negamax(d, -INF, INF, 0, false);
        if (this.rootMove) best = this.rootMove;
        if (this.stop) break;
        bestScore = score; reached = d;
        if (Math.abs(score) > MATE - MAXPLY) break;
        if (Date.now() - t0 > ms * 0.45) break;
      }
      return { move: best, score: bestScore, depth: reached, nodes: this.nodes };
    }

    noisy(pos, cfg, legal) {
      this.begin(pos, cfg.time, false);
      let best = legal[0], bestScore = -Infinity;
      for (const m of legal) {
        pos.make(m);
        const sc = -this.negamax(cfg.depth - 1, -INF, INF, 1, true);
        pos.unmake();
        const total = sc + (Math.random() * 2 - 1) * cfg.noise;
        if (total > bestScore) { bestScore = total; best = m; }
      }
      return { move: best, score: bestScore, depth: cfg.depth, nodes: this.nodes };
    }
  }

  const searchers = {};
  function getSearcher(bits) { return searchers[bits] || (searchers[bits] = new Searcher(bits)); }

  // Choose a move for the side to move. opts.timeScale shrinks thinking time (fallback mode).
  function findMove(pos, level, opts) {
    opts = opts || {};
    const cfg = LEVELS[level] || LEVELS[3], t0 = Date.now();
    const legal = pos.legalMoves();
    if (!legal.length) return { move: 0 };
    if (legal.length === 1) return { move: legal[0], depth: 0, score: 0, nodes: 0, ms: 0 };
    if (cfg.random) {
      const sq = pos.sq;
      const caps = legal.filter(m => sq[(m >> 6) & 63] !== 0);
      const pool = caps.length && Math.random() < 0.5 ? caps : legal;
      return { move: pool[Math.floor(Math.random() * pool.length)], depth: 0, score: 0, nodes: 0, ms: 0 };
    }
    const s = getSearcher(cfg.bits);
    if (pos.hl.length <= 2) s.clear();
    const scale = opts.timeScale || 1;
    let res;
    if (cfg.noise) {
      if (Math.random() < cfg.blunder) res = { move: legal[Math.floor(Math.random() * legal.length)], depth: 0, nodes: 0, score: 0 };
      else res = s.noisy(pos, Object.assign({}, cfg, { time: cfg.time * scale }), legal);
    } else {
      res = s.iterate(pos, cfg, cfg.time * scale, legal);
    }
    res.ms = Date.now() - t0;
    return res;
  }

  return { findMove, evaluate, LEVELS };
});
