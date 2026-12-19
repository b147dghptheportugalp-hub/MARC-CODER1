/* Shared chess rules engine (browser, Web Worker and Node server).
   Board: 64 squares, index = row*8 + col, row 0 = rank 8 (black's back rank).
   Pieces: 1 P, 2 N, 3 B, 4 R, 5 Q, 6 K. White positive, black negative. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ChessEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const WHITE = 0, BLACK = 1;
  const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
  const F_EP = 1, F_CASTLE = 2, F_DOUBLE = 3;
  const PROMO_CHAR = { 2: 'n', 3: 'b', 4: 'r', 5: 'q' };
  const PROMO_FROM_CHAR = { n: 2, b: 3, r: 4, q: 5 };

  // ---------- precomputed geometry ----------
  const DIRS = [[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[-1,1],[1,-1],[1,1]];
  const RAYS = [], KNIGHT_T = [], KING_T = [];
  for (let s = 0; s < 64; s++) {
    const r = s >> 3, c = s & 7;
    RAYS.push(DIRS.map(([dr, dc]) => {
      const ray = [];
      for (let rr = r + dr, cc = c + dc; rr >= 0 && rr < 8 && cc >= 0 && cc < 8; rr += dr, cc += dc) ray.push(rr * 8 + cc);
      return ray;
    }));
    const kn = [], kg = [];
    for (const [dr, dc] of [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]]) {
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) kn.push(rr * 8 + cc);
    }
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) kg.push(rr * 8 + cc);
    }
    KNIGHT_T.push(kn); KING_T.push(kg);
  }

  // castling-rights mask by square touched (e1/a1/h1 and e8/a8/h8)
  const CMASK = new Int8Array(64).fill(15);
  CMASK[60] = 12; CMASK[63] = 14; CMASK[56] = 13;
  CMASK[4] = 3;   CMASK[7] = 11;  CMASK[0] = 7;

  // ---------- zobrist hashing (two 32-bit halves) ----------
  let seed = 0x9e3779b9 | 0;
  function rnd() { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed | 0; }
  const PLO = [], PHI = [];
  for (let i = 0; i < 13; i++) {
    PLO.push(new Int32Array(64)); PHI.push(new Int32Array(64));
    for (let s = 0; s < 64; s++) { PLO[i][s] = rnd(); PHI[i][s] = rnd(); }
  }
  const CA_LO = new Int32Array(16), CA_HI = new Int32Array(16);
  const EP_LO = new Int32Array(8), EP_HI = new Int32Array(8);
  for (let i = 0; i < 16; i++) { CA_LO[i] = rnd(); CA_HI[i] = rnd(); }
  for (let i = 0; i < 8; i++) { EP_LO[i] = rnd(); EP_HI[i] = rnd(); }
  const SIDE_LO = rnd(), SIDE_HI = rnd();

  const mk = (from, to, promo, flag) => from | (to << 6) | ((promo || 0) << 12) | ((flag || 0) << 15);

  class Position {
    constructor() { this.sq = new Int8Array(64); this.reset(); }

    reset() {
      this.sq.fill(0);
      const back = [R, N, B, Q, K, B, N, R];
      for (let c = 0; c < 8; c++) {
        this.sq[c] = -back[c]; this.sq[8 + c] = -P;
        this.sq[48 + c] = P;   this.sq[56 + c] = back[c];
      }
      this.turn = WHITE; this.castle = 15; this.ep = -1; this.half = 0; this.full = 1;
      this.kingSq = [60, 4];
      this._finishSetup();
    }

    _finishSetup() {
      this.st = [];
      this.computeHash();
      this.hl = [this.lo]; this.hh = [this.hi];
    }

    setFen(fen) {
      const [place, side, cas, ep, hm, fm] = fen.trim().split(/\s+/);
      this.sq.fill(0);
      const map = { p: 1, n: 2, b: 3, r: 4, q: 5, k: 6 };
      let r = 0, c = 0;
      for (const ch of place) {
        if (ch === '/') { r++; c = 0; }
        else if (/\d/.test(ch)) c += +ch;
        else {
          const lower = ch.toLowerCase(), v = map[lower], black = ch === lower;
          this.sq[r * 8 + c] = black ? -v : v;
          if (v === K) this.kingSq[black ? 1 : 0] = r * 8 + c;
          c++;
        }
      }
      this.turn = side === 'b' ? BLACK : WHITE;
      this.castle = 0;
      for (const ch of cas || '') this.castle |= { K: 1, Q: 2, k: 4, q: 8 }[ch] || 0;
      this.ep = (ep && ep !== '-') ? (8 - +ep[1]) * 8 + (ep.charCodeAt(0) - 97) : -1;
      this.half = +hm || 0; this.full = +fm || 1;
      this._finishSetup();
    }

    computeHash() {
      let lo = 0, hi = 0;
      for (let s = 0; s < 64; s++) {
        const p = this.sq[s];
        if (p) { lo ^= PLO[p + 6][s]; hi ^= PHI[p + 6][s]; }
      }
      lo ^= CA_LO[this.castle]; hi ^= CA_HI[this.castle];
      if (this.ep >= 0) { lo ^= EP_LO[this.ep & 7]; hi ^= EP_HI[this.ep & 7]; }
      if (this.turn === BLACK) { lo ^= SIDE_LO; hi ^= SIDE_HI; }
      this.lo = lo; this.hi = hi;
    }

    isAttacked(s, by) {
      const sq = this.sq, r = s >> 3, c = s & 7, sg = by === WHITE ? 1 : -1;
      if (by === WHITE) {
        if (r < 7) { if (c > 0 && sq[s + 7] === P) return true; if (c < 7 && sq[s + 9] === P) return true; }
      } else if (r > 0) {
        if (c > 0 && sq[s - 9] === -P) return true; if (c < 7 && sq[s - 7] === -P) return true;
      }
      const kn = KNIGHT_T[s];
      for (let i = 0; i < kn.length; i++) if (sq[kn[i]] === sg * N) return true;
      const kg = KING_T[s];
      for (let i = 0; i < kg.length; i++) if (sq[kg[i]] === sg * K) return true;
      const rays = RAYS[s];
      for (let d = 0; d < 8; d++) {
        const ray = rays[d];
        for (let i = 0; i < ray.length; i++) {
          const p = sq[ray[i]];
          if (p) {
            if (p === sg * Q || (d < 4 ? p === sg * R : p === sg * B)) return true;
            break;
          }
        }
      }
      return false;
    }

    inCheck(color) { return this.isAttacked(this.kingSq[color], 1 - color); }

    // Pseudo-legal moves. capsOnly = captures + promotions (for quiescence search).
    gen(capsOnly) {
      const moves = [], sq = this.sq, us = this.turn, sg = us === WHITE ? 1 : -1;
      for (let s = 0; s < 64; s++) {
        const p = sq[s] * sg;
        if (p <= 0) continue;
        if (p === P) {
          const dir = us === WHITE ? -8 : 8, startRow = us === WHITE ? 6 : 1, lastRow = us === WHITE ? 0 : 7;
          const r = s >> 3, c = s & 7, t = s + dir;
          if (sq[t] === 0) {
            if ((t >> 3) === lastRow) { for (let pr = 5; pr >= 2; pr--) moves.push(mk(s, t, pr, 0)); }
            else if (!capsOnly) {
              moves.push(mk(s, t, 0, 0));
              if (r === startRow && sq[t + dir] === 0) moves.push(mk(s, t + dir, 0, F_DOUBLE));
            }
          }
          for (let dc = -1; dc <= 1; dc += 2) {
            const nc = c + dc;
            if (nc < 0 || nc > 7) continue;
            const t2 = t + dc, q = sq[t2];
            if (q * sg < 0) {
              if ((t2 >> 3) === lastRow) { for (let pr = 5; pr >= 2; pr--) moves.push(mk(s, t2, pr, 0)); }
              else moves.push(mk(s, t2, 0, 0));
            } else if (q === 0 && t2 === this.ep) moves.push(mk(s, t2, 0, F_EP));
          }
        } else if (p === N || p === K) {
          const tg = p === N ? KNIGHT_T[s] : KING_T[s];
          for (let i = 0; i < tg.length; i++) {
            const t = tg[i], q = sq[t];
            if (q === 0) { if (!capsOnly) moves.push(mk(s, t, 0, 0)); }
            else if (q * sg < 0) moves.push(mk(s, t, 0, 0));
          }
        } else {
          const d0 = p === B ? 4 : 0, d1 = p === R ? 4 : 8, rays = RAYS[s];
          for (let d = d0; d < d1; d++) {
            const ray = rays[d];
            for (let i = 0; i < ray.length; i++) {
              const t = ray[i], q = sq[t];
              if (q === 0) { if (!capsOnly) moves.push(mk(s, t, 0, 0)); }
              else { if (q * sg < 0) moves.push(mk(s, t, 0, 0)); break; }
            }
          }
        }
      }
      if (!capsOnly && this.castle) {
        if (us === WHITE) {
          if ((this.castle & 1) && sq[60] === K && !sq[61] && !sq[62] && sq[63] === R &&
              !this.isAttacked(60, BLACK) && !this.isAttacked(61, BLACK) && !this.isAttacked(62, BLACK))
            moves.push(mk(60, 62, 0, F_CASTLE));
          if ((this.castle & 2) && sq[60] === K && !sq[59] && !sq[58] && !sq[57] && sq[56] === R &&
              !this.isAttacked(60, BLACK) && !this.isAttacked(59, BLACK) && !this.isAttacked(58, BLACK))
            moves.push(mk(60, 58, 0, F_CASTLE));
        } else {
          if ((this.castle & 4) && sq[4] === -K && !sq[5] && !sq[6] && sq[7] === -R &&
              !this.isAttacked(4, WHITE) && !this.isAttacked(5, WHITE) && !this.isAttacked(6, WHITE))
            moves.push(mk(4, 6, 0, F_CASTLE));
          if ((this.castle & 8) && sq[4] === -K && !sq[3] && !sq[2] && !sq[1] && sq[0] === -R &&
              !this.isAttacked(4, WHITE) && !this.isAttacked(3, WHITE) && !this.isAttacked(2, WHITE))
            moves.push(mk(4, 2, 0, F_CASTLE));
        }
      }
      return moves;
    }

    legalMoves() {
      const pseudo = this.gen(false), out = [], us = this.turn;
      for (let i = 0; i < pseudo.length; i++) {
        this.make(pseudo[i]);
        if (!this.inCheck(us)) out.push(pseudo[i]);
        this.unmake();
      }
      return out;
    }

    make(m) {
      const sq = this.sq, from = m & 63, to = (m >> 6) & 63, promo = (m >> 12) & 7, flag = (m >> 15) & 7;
      const us = this.turn, sg = us === WHITE ? 1 : -1, piece = sq[from];
      let cap = sq[to], capSq = to;
      if (flag === F_EP) { capSq = us === WHITE ? to + 8 : to - 8; cap = sq[capSq]; }
      this.st.push(m, cap, this.castle, this.ep, this.half, this.lo, this.hi);
      let lo = this.lo, hi = this.hi;
      if (this.ep >= 0) { lo ^= EP_LO[this.ep & 7]; hi ^= EP_HI[this.ep & 7]; }
      lo ^= CA_LO[this.castle]; hi ^= CA_HI[this.castle];
      lo ^= PLO[piece + 6][from]; hi ^= PHI[piece + 6][from]; sq[from] = 0;
      if (cap) { lo ^= PLO[cap + 6][capSq]; hi ^= PHI[cap + 6][capSq]; sq[capSq] = 0; }
      const placed = promo ? sg * promo : piece;
      sq[to] = placed; lo ^= PLO[placed + 6][to]; hi ^= PHI[placed + 6][to];
      if (flag === F_CASTLE) {
        let rf, rt;
        if (to === 62) { rf = 63; rt = 61; } else if (to === 58) { rf = 56; rt = 59; }
        else if (to === 6) { rf = 7; rt = 5; } else { rf = 0; rt = 3; }
        const rook = sg * R;
        sq[rf] = 0; sq[rt] = rook;
        lo ^= PLO[rook + 6][rf] ^ PLO[rook + 6][rt]; hi ^= PHI[rook + 6][rf] ^ PHI[rook + 6][rt];
      }
      if (piece === K || piece === -K) this.kingSq[us] = to;
      this.castle &= CMASK[from] & CMASK[to];
      let ep = -1;
      if (flag === F_DOUBLE) {
        const enemyPawn = -sg * P, col = to & 7;
        if ((col > 0 && sq[to - 1] === enemyPawn) || (col < 7 && sq[to + 1] === enemyPawn)) ep = (from + to) >> 1;
      }
      this.ep = ep;
      this.half = (piece === P || piece === -P || cap) ? 0 : this.half + 1;
      if (us === BLACK) this.full++;
      this.turn = 1 - us;
      lo ^= SIDE_LO; hi ^= SIDE_HI;
      lo ^= CA_LO[this.castle]; hi ^= CA_HI[this.castle];
      if (ep >= 0) { lo ^= EP_LO[ep & 7]; hi ^= EP_HI[ep & 7]; }
      this.lo = lo; this.hi = hi; this.hl.push(lo); this.hh.push(hi);
    }

    unmake() {
      const st = this.st, n = st.length;
      const hi = st[n - 1], lo = st[n - 2], half = st[n - 3], ep = st[n - 4], castle = st[n - 5], cap = st[n - 6], m = st[n - 7];
      st.length = n - 7; this.hl.pop(); this.hh.pop();
      const us = 1 - this.turn, sg = us === WHITE ? 1 : -1, sq = this.sq;
      this.turn = us;
      const from = m & 63, to = (m >> 6) & 63, promo = (m >> 12) & 7, flag = (m >> 15) & 7;
      const piece = promo ? sg * P : sq[to];
      sq[from] = piece;
      if (flag === F_EP) { sq[to] = 0; sq[us === WHITE ? to + 8 : to - 8] = cap; }
      else sq[to] = cap;
      if (flag === F_CASTLE) {
        let rf, rt;
        if (to === 62) { rf = 63; rt = 61; } else if (to === 58) { rf = 56; rt = 59; }
        else if (to === 6) { rf = 7; rt = 5; } else { rf = 0; rt = 3; }
        sq[rf] = sg * R; sq[rt] = 0;
      }
      if (piece === K || piece === -K) this.kingSq[us] = from;
      this.castle = castle; this.ep = ep; this.half = half; this.lo = lo; this.hi = hi;
      if (us === BLACK) this.full--;
    }

    makeNull() {
      this.st.push(0, 0, this.castle, this.ep, this.half, this.lo, this.hi);
      let lo = this.lo ^ SIDE_LO, hi = this.hi ^ SIDE_HI;
      if (this.ep >= 0) { lo ^= EP_LO[this.ep & 7]; hi ^= EP_HI[this.ep & 7]; }
      this.ep = -1; this.turn = 1 - this.turn; this.half++;
      this.lo = lo; this.hi = hi; this.hl.push(lo); this.hh.push(hi);
    }
    unmakeNull() {
      const st = this.st, n = st.length;
      this.hi = st[n - 1]; this.lo = st[n - 2]; this.half = st[n - 3]; this.ep = st[n - 4];
      st.length = n - 7; this.hl.pop(); this.hh.pop();
      this.turn = 1 - this.turn;
    }

    // how many times the current position has occurred (including now)
    repCount() {
      const n = this.hl.length, lim = Math.max(0, n - 1 - this.half);
      let cnt = 1;
      for (let i = n - 3; i >= lim; i -= 2) if (this.hl[i] === this.lo && this.hh[i] === this.hi) cnt++;
      return cnt;
    }

    insufficientMaterial() {
      let minors = 0, knight = false; const bishopColors = [];
      for (let s = 0; s < 64; s++) {
        const p = Math.abs(this.sq[s]);
        if (p === P || p === R || p === Q) return false;
        if (p === N) { minors++; knight = true; }
        if (p === B) { minors++; bishopColors.push(((s >> 3) + (s & 7)) & 1); }
      }
      if (minors <= 1) return true;
      return !knight && bishopColors.every(c => c === bishopColors[0]);
    }

    status(legal) {
      legal = legal || this.legalMoves();
      const check = this.inCheck(this.turn);
      if (!legal.length) {
        return check ? { over: true, reason: 'checkmate', winner: this.turn === WHITE ? 'b' : 'w' }
                     : { over: true, reason: 'stalemate', winner: null };
      }
      if (this.insufficientMaterial()) return { over: true, reason: 'insufficient material', winner: null };
      if (this.repCount() >= 3) return { over: true, reason: 'threefold repetition', winner: null };
      if (this.half >= 100) return { over: true, reason: 'the 50-move rule', winner: null };
      return { over: false, check };
    }

    // Find the legal move matching from/to (square indexes) and optional promotion letter.
    parseMove(from, to, promoChar) {
      const want = promoChar ? (PROMO_FROM_CHAR[String(promoChar).toLowerCase()] || 0) : 0;
      let fallback = 0;
      for (const m of this.legalMoves()) {
        if ((m & 63) !== from || ((m >> 6) & 63) !== to) continue;
        const pr = (m >> 12) & 7;
        if (pr === want) return m;
        if (pr === Q) fallback = m;
      }
      return want ? 0 : fallback;
    }
  }

  function moveInfo(m) {
    const promo = (m >> 12) & 7;
    const o = { from: m & 63, to: (m >> 6) & 63 };
    if (promo) o.promo = PROMO_CHAR[promo];
    return o;
  }
  const isCastle = m => ((m >> 15) & 7) === F_CASTLE;
  const isEnPassant = m => ((m >> 15) & 7) === F_EP;

  function perft(pos, depth) {
    if (depth === 0) return 1;
    const moves = pos.legalMoves();
    if (depth === 1) return moves.length;
    let n = 0;
    for (const m of moves) { pos.make(m); n += perft(pos, depth - 1); pos.unmake(); }
    return n;
  }

  return { Position, WHITE, BLACK, P, N, B, R, Q, K, moveInfo, isCastle, isEnPassant, perft,
           from: m => m & 63, to: m => (m >> 6) & 63, promoOf: m => (m >> 12) & 7 };
});
