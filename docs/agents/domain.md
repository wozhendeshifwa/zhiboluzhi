# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Layout

This repository uses a single-context layout:

- `GLOSSARY.md` at the repo root
- `docs/adr/` for architecture decisions

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in.

If either path does not exist, proceed silently. Don't flag its absence or suggest creating it upfront. The `/domain-modeling` skill creates them lazily when terms or decisions are actually resolved.

## Use the glossary's vocabulary

When output names a domain concept, use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the needed concept isn't in the glossary yet, either reconsider whether you're inventing language the project doesn't use, or note the real gap for `/domain-modeling`.

## Flag ADR conflicts

If output contradicts an existing ADR, surface it explicitly rather than silently overriding it:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
