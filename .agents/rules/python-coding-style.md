---
trigger: glob
globs: '**/*.py'
---

# Python Coding Style

> This file extends [common/coding-style.md](./common-coding-style.md) with concise Python-specific constraints. For detailed idioms and testing examples, load the `python-patterns` and `python-testing` skills on demand.

## Types and Data Models

- Annotate all public function parameters and return types using modern syntax (`list[str]`, `dict[str, object]`, `X | None`).
- Avoid `Any` except at untyped external boundaries; validate external payloads before use.
- Prefer `@dataclass(frozen=True)`, `NamedTuple`, or `TypedDict` over untyped dicts for structured data.

## Immutability and Idioms

- Never use mutable default arguments (`def fn(items: list[str] | None = None)`).
- Prefer returning new collections or frozen dataclasses rather than mutating caller-owned objects in place.
- Follow PEP 8 naming: `snake_case` for functions/variables/modules, `PascalCase` for classes, `UPPER_SNAKE_CASE` for constants.
- Use `pathlib.Path` for filesystem paths and context managers (`with`) for resources.

## Error Handling and Security

- Never use bare `except:` or silently swallow exceptions; catch specific exception types and propagate or log with structured context.
- Never build SQL queries with f-strings or `%` formatting — use parameterized queries.
- Never pass `shell=True` with untrusted input to `subprocess`; pass an argument list instead.
- Never use `eval`, `exec`, `pickle.loads`, or `yaml.load` (use `yaml.safe_load`) on untrusted input.
- Validate user-supplied paths against directory traversal before file I/O.

## Verification and Testing

- Rely on project tooling (`ruff`, `mypy`, `pytest`) for formatting, lint, static types, and tests rather than manual style checks.
- Keep unit tests deterministic: isolate time, randomness, network, and AWS/external SDK calls at module boundaries.
- Use the `python-reviewer` subagent for focused Python code review.
