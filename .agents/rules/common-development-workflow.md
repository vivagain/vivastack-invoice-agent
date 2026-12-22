---
trigger: always_on
---

# Development Workflow

> This file extends [common/git-workflow.md](./common-git-workflow.md) with the full feature development process that happens before git operations.

The Feature Implementation Workflow describes the development pipeline: research, planning, TDD, code review, and then committing to git.

## Feature Implementation Workflow

> When the repository defines a project-specific workflow (such as `/dev-workflow` in `AGENTS.md`), follow that workflow first.

0. **Research & Reuse** _(before net-new implementation)_
   - **Codebase first:** Inspect existing workspace modules, utilities, and tests to reuse established patterns before writing new code.
   - **Library docs second:** Use Context7 or primary vendor docs when available to confirm API behavior and version-specific details.
   - **External search when network is available:** Check package registries or open-source references (`gh search`, web search) before hand-rolling non-trivial utilities, skipping network steps when running in an offline sandbox.

1. **Plan First**
   - Use **planner** agent to create implementation plan
   - Generate planning docs before coding: PRD, architecture, system_design, tech_doc, task_list
   - Identify dependencies and risks
   - Break down into phases

2. **TDD Approach**
   - Use **tdd-guide** agent
   - Write tests first (RED)
   - Implement to pass tests (GREEN)
   - Refactor (IMPROVE)
   - Verify 80%+ coverage

3. **Code Review**
   - Use **code-reviewer** agent immediately after writing code
   - Address CRITICAL and HIGH issues
   - Fix MEDIUM issues when possible

4. **Commit & Push**
   - Detailed commit messages
   - Follow conventional commits format
   - See [git-workflow.md](./common-git-workflow.md) for commit message format and PR process

5. **Pre-Review Checks**
   - Verify all automated checks (CI/CD) are passing
   - Resolve any merge conflicts
   - Ensure branch is up to date with target branch
   - Only request review after these checks pass
