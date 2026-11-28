## cmd.exe

- Use cmd syntax: `%VAR%`, not `$env:VAR` and not `$VAR`.
- Chain with `&&` (or `&`); do not use `;` or PowerShell pipeline semantics.
- Prefer built-ins: `dir`, `type`, `copy`, `move`, `del`, `findstr`, `where`, `tasklist`, `taskkill`.
- One command line per `exec`. Multi-line cmd blocks and full-screen interactive programs are not supported; write a `.bat`/`.cmd` file with `remote_fs` for complex work.
- `curl` here is the real `curl.exe`; PowerShell's `curl` alias does not exist.
- Use native paths such as `C:\...` and quote paths containing spaces. Read `exit_code` from the result; the shell wrapper exposes it.
- This line shell uses the system OEM code page for stdin/stdout (for example 936), so non-ASCII commands and paths work. Characters outside the OEM code page need the PowerShell terminal profile.
