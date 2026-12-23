# Troubleshooting (verified on Windows 11 Pro 26300 host and guest, Hyper-V Gen2)

| Symptom | Cause | Fix |
|---|---|---|
| `base`: "PowerShell Direct ... not ready" | Wrong guest account or password, or the VM is stuck in setup/OOBE | Ask the user for the guest's local admin account. Check the console with `vm-thumb.ps1 -VMName hvbase-<name> -OutFile x.png` |
| `base`: "autologon desktop=False" | The account needs a password for autologon, or it is a Microsoft account | Use a local account that has a password |
| Autologon settings vanish after a restart | `Restart-VM -Force` is a hard reset, so fresh registry writes are lost | hv restarts from inside the guest (`Restart-Computer`). Do the same if you script the VM yourself |
| Guest `.ps1` won't run over PowerShell Direct ("스크립트를 실행할 수 없으므로") | A client OS defaults to the Restricted policy | The bake sets `ExecutionPolicy Bypass` (LocalMachine) |
| A step with a screenshot takes ~25s | Returning a `byte[]` over remoting serializes it element by element | hv returns base64. Keep it that way if you change the code |
| Step answers nothing / "agent did not answer" | A modal dialog or crashed app is blocking, or the agent died | `hv screen -Name <env>` to look; `hv start` reverts and restarts everything |
| UI calls fail in `exec` | PowerShell Direct is a non-interactive logon (no desktop) | Use `step`/`run`, or `exec -Desktop` |
| App behaves differently from a user's PC (e.g. drag from Explorer blocked) | It runs elevated, so UIPI isolates it from the medium-integrity Explorer | `step launch -Medium` |
| `create`/`start`: "only N GB RAM free" | Host memory | Ask the user to stop other VMs or environments, or pass a lower `-MemoryGB` to `create` |
| `start`: "in use by ..." / "N session(s) are queued ahead" | Another session holds it, or others are waiting | Tell the user, then run `start -Wait` in the background to queue. Only with the user's OK, `-Force` takes it over |
| "-Lease is required" / "lease ... is no longer valid" | No token, or it was stopped or taken over | Pass the token from your `start`. `list` shows your own session's token. If it was taken over, stop using the environment and queue again |
| `start -Wait` exits at once with "the caller of this wait has gone away" | Its parent shell died, for example because the background task was stopped | Run it again as a background command |
| A queue entry or lease outlives a crashed session | It doesn't: the next `list`/`start` drops entries whose process ended | Run `hv list` to trigger the cleanup |
| `Get-EnvRec`: "VM no longer exists" | The VM was deleted in Hyper-V Manager | `hv remove -Name <env>` cleans the catalog |
| Children broken after the base was booted or edited | Differencing disks require an unchanged parent | Never boot a base. Rebuild the base and recreate its environments |
| Black or lock-screen console in `screen` | The console session was taken over by an enhanced-session connection, or autologon failed | `hv start` (reverts to `ready`) |

Storage layout (root from `hv list`):
- `bases\<base>.vhdx` is read-only.
- `envs\<env>\` holds the differencing disk, the VM config and the checkpoint (about 5 GB including the
  memory state).

The catalog is at `~/.hyperv-ui-test/catalog.json` and holds the guest passwords. `state\<env>.json` is the
lease, `queue\<env>.json` the waiters, and `locks\` holds the per-environment lock files. Runs (screenshots, reports) go to `~/.hyperv-ui-test/runs/<env>/<stamp>/`.
