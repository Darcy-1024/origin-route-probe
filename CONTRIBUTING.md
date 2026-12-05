# Contributing

Changes to this repository follow a lightweight **Issue → Branch → PR → CI → Merge** workflow.

## Workflow

1. **Open an Issue**
   Create an issue describing the feature, fix, or improvement before starting work (use the `Task / Enhancement` template).
2. **Create a Branch**
   Branch off `main` using a clear prefix such as `feat/...`, `fix/...`, `docs/...`, or `chore/...`.
3. **Make Focused Commits**
   Keep commits small and scoped to one logical change. Use conventional prefixes (`feat:`, `fix:`, `docs:`, `chore:`).
4. **Verify Locally**
   ```sh
   pnpm check
   pnpm build
   ```
5. **Open a Pull Request**
   Reference the issue in the PR description (e.g. `Closes #<number>`), wait for the `CI` workflow (`check` + `build`) to pass, then squash-merge into `main` and delete the branch.
