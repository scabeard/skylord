# Security Policy

## Authorized use

SKYLORD / CobraStrike is red-team **lab** tooling. Run it only against systems
you own or have explicit written authorization to test. Every network-touching
tool is scope-checked server-side (`COBRA_ALLOWED_SCOPE` — empty scope denies
everything), and the GUI binds 127.0.0.1 with no authentication — do not expose
it; SSH port-forward instead.

## Reporting a vulnerability

If you find a security issue **in this project itself**:

- **Do not** open a public issue.
- Report privately via GitHub → Security → Advisories →
  "Report a vulnerability".

Include reproduction steps, the affected commit, and impact. You will get an
acknowledgement as soon as possible.

## What we're interested in

- Scope-guard bypasses (executing against out-of-scope targets)
- Gate bypasses (internet / tunnels / shell / tor enforced by `cobra-mcp.js`)
- Secret leakage (API keys, engagement keypairs, brain contents) via any client
- Path traversal in mission / brain / loot file handling
