---
trigger: always_on
---

# Hooks System

## Auto-Accept Permissions

Use with caution:
- Enable for trusted, well-defined plans
- Disable for exploratory work
- Never bypass permission checks unnecessarily (e.g. avoid `--dangerously-skip-permissions` outside isolated tests)
- Configure workspace hooks in `.agents/hooks.json` (`VCW_HOOK_PROFILE` = `minimal` / `standard` / `strict`) and manage `agy` permissions via `--mode` / `--sandbox` or `~/.gemini/antigravity-cli/settings.json`.
