# Chess.com → Lichess auto-analysis

A userscript that sends every chess.com game you finish to Lichess. It imports the game, opens the Lichess analysis board on your side, and requests Lichess's server (computer) analysis.

## Install

1. Install a userscript manager such as [Violentmonkey](https://violentmonkey.github.io/) or Tampermonkey (Firefox, Chrome, Edge…).
2. Open **[chesscom-to-lichess.user.js](https://raw.githubusercontent.com/Syn3xar/chesscom-to-lichess/main/chesscom-to-lichess.user.js)** and confirm the install.
3. On chess.com, open the userscript manager's menu and choose **"Set my chess.com username"**.
4. To get server analysis, stay logged in to Lichess in the same browser.

The userscript manager will pick up new versions from this repository automatically.

## How it works

- **Game end:** the script watches the game page and chess.com's game-over popup.
- **Moves:** it reads them straight from chess.com's game data (as soon as the game ends) and builds a PGN with clock times. If that data isn't available, it falls back to chess.com's public game archive.
- **Import:** the PGN is sent to Lichess's public import (`lichess.org/api/import`), and the game opens in a new tab.
- **Analysis:** on the Lichess tab, the script presses "Request a computer analysis" for you.

Only games you were playing (or that ended in the last 10 minutes) are imported. Viewing old games does nothing, and aborted games are skipped. A small badge in the bottom-left corner shows what the script is doing.

## Menu

- **Set my chess.com username:** only your own games get imported.
- **Toggle auto-import on/off.**
- **Import this / my latest game now:** retry by hand.

## Notes

- Imported games are public on Lichess and aren't linked to your Lichess account.
- Lichess limits anonymous imports (about 200 per hour).
- It uses [chess.js](https://github.com/jhlywa/chess.js) 0.10.3, loaded from cdnjs and pinned by its SHA-256 hash.
