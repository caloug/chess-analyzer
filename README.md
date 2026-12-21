# Game Analyzer

Paste a chess PGN and get a Stockfish analysis in your browser: eval bar and graph, move ratings
(best / inaccuracy / mistake / blunder), rules-based explanations, and the better move drawn on the board.
Everything runs locally; nothing is uploaded.

## Run locally

Browsers block modules and workers on `file://`, so use a small local server:

    py -m http.server 8000

then open http://localhost:8000

## Publish on GitHub Pages

Repo Settings > Pages > Deploy from a branch > `main` / root.

## How it works

- `js/analysis.js`: win% maths, move classification, accuracy, rules-based explanations (chess.js)
- `js/engine.js`: UCI wrapper around the Stockfish WebAssembly worker
- `js/app.js`: UI
- `engine/`: Stockfish 19 lite single-thread build (GPLv3, see license file)
- `vendor/chess.js`: chess.js 1.4.0 (BSD)

## Licence note

Stockfish is GPLv3, so this project should stay open source under a GPL-compatible licence.
