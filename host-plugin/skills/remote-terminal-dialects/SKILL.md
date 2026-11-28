# Remote terminal dialects

Use this reference when composing commands for a remote Windows node through `remote_shell`, or when a remote command fails in a way that looks like a dialect mistake.

## First decision

1. Call `remote_node_list` and read the node's `terminal.type` (and `compatibility`).
2. Call `remote_shell` with action `open` or `list`; read `shell_kind` on the shell you are addressing.
3. Write the command in that shell's dialect. The shell's `shell_kind` wins when a node has several shells.

`cmd` and `powershell` do not translate into each other. Do not write bash syntax (`export`, `$VAR`, `$(...)`, `2>/dev/null`) into either dialect.

## Dialect differences that cause most failures

| Concern | cmd.exe | Windows PowerShell 5.1 |
|---|---|---|
| Environment variable | `%NAME%` | `$env:NAME` |
| Command chain | `a && b`, `a & b` | `a; b`; use `if ($?)` for conditional; `&&`/`||` need PowerShell 7+ |
| List directory | `dir` | `Get-ChildItem` (or `dir` alias) |
| Read file | `type file` | `Get-Content file` (or `cat` alias) |
| Remove | `del file` / `rmdir /s` | `Remove-Item` (`rm` alias) |
| Search text | `findstr` | `Select-String` |
| Real curl | `curl.exe` | `curl.exe`; `curl` is an `Invoke-WebRequest` alias in 5.1 |
| Path | `C:\dir\file` | `C:\dir\file` (native paths are fine) |
| Exit code | `%ERRORLEVEL%` (the wrapper also returns `exit_code`) | `$LASTEXITCODE` for native programs, `$?` for cmdlets |
| Profiles | `cmd /D` in the wrapper | `-NoProfile`; user aliases and functions are absent |

## cmd.exe examples

```bat
dir /b "C:\ProgramData"
findstr /s /i "needle" "C:\logs\*.log"
copy /Y "C:\tmp\a.txt" "C:\tmp\b.txt"
tasklist /FI "IMAGENAME eq notepad.exe"
curl.exe -sS https://example.invalid/health
```

## Windows PowerShell 5.1 examples

```powershell
Get-ChildItem -Force 'C:\ProgramData'
Get-ChildItem 'C:\logs' -Filter *.log -Recurse | Select-String -Pattern 'needle'
Copy-Item -LiteralPath 'C:\tmp\a.txt' -Destination 'C:\tmp\b.txt' -Force
Get-Process notepad -ErrorAction SilentlyContinue
curl.exe -sS https://example.invalid/health
```

Conditional chain without `&&` in 5.1:

```powershell
Get-ChildItem 'C:\tmp\a.txt'; if ($?) { Get-Content 'C:\tmp\a.txt' }
```

## Limits to remember

- One command line per `remote_shell exec`. The line shell is not a full TTY: multi-line blocks and full-screen programs (vim, top, an interactive menu) are not supported. Write a `.bat`/`.cmd`/`.ps1` file with `remote_fs` and run it for complex work.
- In Windows PowerShell 5.1, a multi-line block sent through stdin may need an extra blank line; prefer `;` or a script file.
- A PowerShell parser error can leave `$?`/`exit_code` from the previous command; read the output for the `ParserError` text.
- Windows PowerShell 5.1 redirects `>` as UTF-16LE by default. For non-ASCII files use `Out-File -Encoding utf8` or `Set-Content -Encoding utf8`.
- The shell output may echo the command line. Treat the echoed line as transport noise, not as command output.
- The cmd line shell uses the system OEM code page for stdin/stdout (for example 936), so Chinese/non-ASCII commands and paths work. Characters outside the OEM code page need the PowerShell terminal profile.
- The node may close every shell when the terminal profile changes. A `shell_not_found` after a settings change means: open a new shell and use the newly reported `terminal.type`.
