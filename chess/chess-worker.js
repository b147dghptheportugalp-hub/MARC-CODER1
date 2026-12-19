/* Runs the AI off the main thread so the page never freezes while it thinks. */
importScripts('chess-engine.js', 'chess-ai.js');
self.onmessage = function (e) {
  const { id, moves, level } = e.data;
  try {
    const pos = new ChessEngine.Position();
    for (const m of moves) pos.make(m);
    const res = ChessAI.findMove(pos, level);
    self.postMessage({ id, move: res.move, depth: res.depth, score: res.score, ms: res.ms });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
