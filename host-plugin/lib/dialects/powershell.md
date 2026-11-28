## Windows PowerShell

- Use PowerShell syntax: `$env:VAR`, cmdlets such as `Get-ChildItem`, `Get-Content`, `Set-Location`, `Remove-Item`, and native paths such as `C:\...`.
- The default built-in terminal is Windows PowerShell 5.1. `&&` and `||` are not available there; use `;` plus `if ($?)`, or separate commands. If the node reports PowerShell 7 or later, `&&` and `||` work.
- In Windows PowerShell 5.1, `curl` and `wget` are aliases for `Invoke-WebRequest`; use `curl.exe` for the real curl. `ls`, `cat`, `rm`, `cp`, and `mv` are aliases with PowerShell semantics, not the cmd or bash programs.
- The shell starts with `-NoProfile`; do not rely on user aliases, functions, or profile scripts.
- One command line per `exec`. Multi-line blocks and full-screen interactive programs are not supported; write a `.ps1` file with `remote_fs` for complex work, and mind Windows PowerShell 5.1 script encoding.
- File redirection encoding differs from PowerShell 7; prefer `Out-File -Encoding utf8` for non-ASCII files.
- Read `exit_code` from the result. After a parser error the code may still reflect the previous command, so inspect the output as well.
