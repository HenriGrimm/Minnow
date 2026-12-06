---
id: windows-shell
kind: tool-usage
label: Windows shell
version: 1
part: tool-usage
description: cmd.exe rules for execute_command. Included only on Windows.
---

**Windows:** `execute_command` uses cmd.exe unless the workspace picks another shell profile. Chain with `&&`, not `;`. No Unix tools or PowerShell cmdlets; use Minnow's file and search tools. cmd.exe cuts a command at its first newline, so pass multi-line text through a file (`git commit -F`, `gh … --body-file`).
