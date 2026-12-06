# Changelog

## 0.1.2 — 2026-12-06

- New: answer length setting, Short (one or two sentences, the default) or Normal (up to four),
  in the coach panel and in Settings → AI Coach. Changing it re-explains the current move.
- Changed: The Toxic Best Friend is now vicious: constant swearing, screaming, personal insults
  about how you play (no slurs), and still the exact chess reason every time.

## 0.1.1 — 2026-12-06

- Fix: LM Studio and other OpenAI-compatible servers returned "empty answer" with reasoning
  models (Qwen3.x and similar). The app now asks for no thinking (`reasoning_effort: none`),
  retries without it for servers that reject the field, and explains the problem if a model
  still spends its whole answer thinking.
- Fix: on Windows checkouts the coach's core prompt was sent with its documentation header.
- Fix: the Windows release build, which failed on the test above.

## 0.1.0 — unreleased

First working version.

- Import from Chess.com (Published-Data API), Lichess (API), PGN files and pasted PGN.
- In-app Stockfish install, update, test, repair; UCI engine layer; Quick/Standard/Deep review.
- Engine-based move classification, accuracy, key moments, evaluation bar and graph.
- Variation exploration with live analysis.
- Twenty coach profiles and a custom coach editor with import/export.
- Built-in local AI runtime (llama.cpp) with a verified model catalogue and hardware-based
  recommendations; LM Studio, Ollama, OpenAI-compatible and Anthropic-compatible providers.
- Local speech with Kokoro; sentence-level streaming; speech queue with cancel on navigation.
- First-run setup wizard; backup, restore, export, repair.

Known gaps are listed in the README under "What is not done".
