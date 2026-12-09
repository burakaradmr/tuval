# Security Policy

## Scope and Threat Model

Tuval is a **local human approval gate** for AI coding agents, not a standalone cryptographic or OS-level sandbox. Before reporting a security issue or making security assumptions, please review [docs/guvenlik-notlari.md](docs/guvenlik-notlari.md) for documented boundaries and known limits (including post-approval shell command scope limits).

## Reporting a Vulnerability

If you discover a security vulnerability (for example: bypassing the pre-approval `PreToolUse` gate, cross-origin/token leakage, XSS in `src/ui.html`, or static preview path traversal):

1. **Do not** open a public issue with exploit details.
2. Report it privately through GitHub's **Private Vulnerability Reporting** (Security Advisories) on https://github.com/burakaradmr/tuval/security/advisories/new.
3. Include reproduction steps, affected version/commit, and expected vs. actual behavior.
