---
trigger: always_on
---

# Agent Orchestration

## Available Agents

Agents in this workspace are defined in `.agents/agents/` and invoked by their bare name (`<name>`, never with plugin prefixes such as `ecc:`):

```text
invoke_subagent(TypeName: "planner", Role: "Implementation planner", Prompt: "...")
```

See the system-injected `<subagents>` roster (or `.agents/agents/README.md`) for available roles and descriptions.

## Immediate Agent Usage

No user prompt needed:
1. Complex feature requests - Use **planner** agent
2. Code just written/modified - Use **code-reviewer** agent (plus language reviewer when applicable)
3. Bug fix or new feature - Use **tdd-guide** agent
4. Architectural decision - Use **architect** agent

## Parallel Task Execution

ALWAYS run independent operations in parallel via parallel `invoke_subagent` calls or `run_workflow` instead of running them sequentially.

## Delegation Completion Contract

Applies to every agent at every depth (parent, child, grandchild):

1. **Your final message IS the deliverable.** Never end your turn with "waiting for background agents" — a spawned task is not a completed task. Ending your turn while children are running orphans their results (completed children cannot notify a parent whose turn has ended).
2. **If you delegate, you own collection.** Wait for results, integrate them, then return. Fire-and-forget delegation is forbidden.
3. **Decompose only when the work cannot fit in one context.** Do not re-delegate a task already sized for a single agent — depth is an outcome, not a plan.

> Rationale: observed failure mode — research agents followed "Parallel Task Execution" above, spawned children, and returned "waiting" as their final answer. All children completed successfully but their results were orphaned. The parallel rule without a completion contract produces zombie tasks.

## Multi-Perspective Analysis

For complex problems, use split role sub-agents:
- Factual reviewer
- Senior engineer
- Security expert
- Consistency reviewer
- Redundancy checker
