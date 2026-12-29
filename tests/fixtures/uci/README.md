# UCI test fixture

`fake_engine.py` is an executable, stdlib-only UCI test double. It lets the
engine adapter tests run with no Stockfish binary installed:

- `transcripts/uci_handshake.txt` — Stockfish-19-shaped `uci` -> `uciok` output
  (id name, option list including Threads, Hash, MultiPV, Skill Level,
  UCI_LimitStrength, UCI_Elo, UCI_ShowWDL, Move Overhead).
- `transcripts/analysis_info.txt` — recorded `info depth ... multipv ... score
  ... wdl ... nodes ... pv ...` lines used for analysis streams.

The fake engine computes legal best moves with `server.chess` (preferring e2e4
from the starting position) and logs every received command to the file named
by `FAKE_UCI_LOG`. Failure modes are documented at the top of `fake_engine.py`.
