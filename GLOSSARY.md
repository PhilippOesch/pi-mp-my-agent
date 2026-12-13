# Glossary

Domain vocabulary for this repo. Future architecture reviews use these terms; do not rename without updating usages.

## Agent registry

The deep module that owns everything between agent files on disk and consumers in the subagents extension: file parsing, scope resolution, precedence (project &gt; user &gt; package), lookup by name, and availability text. Resolves fresh on every call — no cache.

## Agent index

The frozen snapshot returned by `registry.resolve(cwd, scope)`. Answers "which agents exist under this scope": look up by name, list all, filter by source or confirmation flag, project directory. Travels through the dispatch context; consumers query it instead of receiving raw agent arrays.

## Comet indicator

The editor surface's working-status animation: a comet of segments that bounces across the row and cycles rainbow colors. Lives in `comet.ts` behind a zero-parameter interface; all tuning stays inside. _Avoid_: sweep.

## Surface footer

The editor surface's replacement for pi's built-in footer: the same pwd line, token stats, and context percentage, minus the model/cost right side. An adapter gathers and memoizes session data; a pure builder turns it into lines. Matching pi's formats is intentional — divergence is a defect.
