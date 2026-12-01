# Security Policy

## Supported Versions

**Aegis-Net is currently Alpha software.**

| Version / Branch | Security Support |
| --- | --- |
| `main` (Alpha) | Active best-effort fixes |
| Older snapshots / tags | Not supported |

Run Aegis-Net **only on `localhost` or a trusted private network**. Do not expose `aegis-hub` or `aegisd` directly to the public internet.

## Important Security Boundaries & Known Limitations

1. **The `aegisd` sandbox is NOT a security boundary.**
   `aegisd` creates Linux namespaces (`nix::sched::clone`) and `cgroups v2` resource limits (`memory.max`, `cpu.max`, `pids.max`) for local process accounting and chaos-testing isolation. It does **not** currently apply `seccomp` BPF syscall filters, `pivot_root` filesystem jails, capability dropping, or AppArmor/SELinux profiles. **Do not run untrusted or hostile code inside an `aegisd` sandbox.**

2. **No built-in TLS / mTLS yet.**
   gRPC (`127.0.0.1:9090`) and HTTP/WebSocket (`127.0.0.1:8080`) listeners bind to localhost by default and use plaintext transport. If you tunnel traffic across hosts, wrap connections in TLS (e.g. reverse proxy) or an SSH/WireGuard tunnel.

3. **Shared Bearer Token Authentication.**
   `aegis-hub` supports an optional shared bearer token via `-auth-token` / `AEGIS_AUTH_TOKEN` (for HTTP `Authorization: Bearer`, WebSocket `?token=`, and gRPC metadata) and `--allowed-origins` / `AEGIS_ALLOWED_ORIGINS` for WebSocket origin checks. There is no RBAC or multi-user identity system yet.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories:

- **GitHub Private Vulnerability Reporting:** [Open a draft security advisory](https://github.com/saswatdutta1310/Aeiges.net/security/advisories/new)

When reporting, please include:

- Affected component (`agent-rust`, `hub-go`, `aegisctl`, `ui`, or deployment files)
- OS, kernel version (`uname -r`), and `cgroups v2` configuration (if Linux agent-related)
- Clear reproduction steps or a minimal proof of concept
- Expected vs. actual security impact

We aim to acknowledge reports within **72 hours** and provide an assessment or remediation plan as quickly as possible.
