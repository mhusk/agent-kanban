# Implementation Plan: Click to edit card fields

- **Date:** 2026-11-28
- **Status:** Superseded
- **Scope:** Absorbed into [`desktop-card-panel.md`](completed/desktop-card-panel.md). Do not implement from this file.

## Goal

Click-to-edit title and description, Command/Control+Return to save, Escape or a click outside to discard, and the same keys to post a comment now belong to the desktop board panel.

The four always-open sections for tags, people, due date, and repeat, each with its own Save button, are retired. Those fields are chips and add-on controls in the desktop panel.

`CardDetailPage` stays as it is. The phone, desktop List, Schedule, the command palette, and a direct card URL do not get this editing model in that plan. A later feature can redesign the phone.
