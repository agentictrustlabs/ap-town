# Security policy

Please use **Security → Report a vulnerability** on this repository if that option is available.
If it is missing, ask a maintainer for a private reporting channel without disclosing any details.
Keep exploits, keys, personal information and deployment details out of public issues, pull requests
and discussions. Use synthetic data and a test deployment you control to reproduce the issue.

In a private report, include the affected revision, prerequisites, impact and a minimal reproduction
with secrets removed. Coordinate disclosure with maintainers so affected operators have time to
mitigate. If a key may have escaped, revoke its grants and rotate it immediately.

Demo rosters contain public identifiers only. Keep custodian keys in separate
operator-controlled storage. Before reusing a historical demo identity, replace
any exposed keys, revoke grants they controlled and verify the new custody.
