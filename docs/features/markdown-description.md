# Implementation Plan: Markdown card descriptions

- **Date:** 2026-11-28
- **Status:** Superseded
- **Scope:** Absorbed into [`desktop-card-panel.md`](completed/desktop-card-panel.md). Do not implement from this file.

## Goal

The formatted description, paste, bold and list shortcuts, and the TipTap editor now belong to the desktop board panel. The stored value is still a markdown string.

The editor is not mounted on `CardDetailPage`. The phone keeps the current description textarea. The `768px` toolbar cutoff from the earlier draft is not part of the desktop panel, because that panel only exists at desktop width.
