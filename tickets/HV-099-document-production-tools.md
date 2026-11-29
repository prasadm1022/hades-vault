---
id: HV-099
title: Document production tools
phase: P4
epic: connectors
area: packages/connectors
status: deferred
priority: p2
depends_on:
  - HV-096
reuse:
  - mode: integrate
    source: wordcraft
  - mode: integrate
    source: gridcraft
  - mode: integrate
    source: deckcraft
  - mode: integrate
    source: pdfcraft
---

## Goal

Headless docx, xlsx, pptx and PDF production and reading as MCP sidecars.

## Acceptance criteria

- [ ] Reports render to docx and xlsx
- [ ] PDF read, fill and redact

## Notes

Reports ship as Markdown, CSV and HTML in v0.1.
