# Where the files live

📖 [中文](zh-CN/files.md)

tunnel owns four kinds of files and touches nothing else on your disk:
**config** (`config.json`), **state** (`requests.jsonl`, and `tunnel.pid` and
`tunnel.log` once one was started in the background), **data**
(`recordings/`) and **the CA** (`ca.pem`, `ca-key.pem`).

Where the first three go is chosen the way git chooses a config: explicit
first, then the project, then you.

1. `--config-dir` on `tunnel serve`, or `TUNNEL_CONFIG_DIR`
2. the nearest `.tunnel/`, searching upwards from where the server was started
   — `tunnel init` creates one for the project you are in
3. otherwise the user directories

In the first two cases all three land in that one directory, which is what
makes a project's `.tunnel/` a single thing to delete. At the user level they
are split the way the platform splits them:

| | macOS and Linux | Windows |
| --- | --- | --- |
| config | `~/.config/tunnel/` (`$XDG_CONFIG_HOME`) | `%APPDATA%\tunnel` |
| state | `~/.local/state/tunnel/` (`$XDG_STATE_HOME`) | `%LOCALAPPDATA%\tunnel` |
| data | `~/.local/share/tunnel/` (`$XDG_DATA_HOME`) | `%LOCALAPPDATA%\tunnel` |

macOS gets `~/.config` rather than `~/Library/Application Support` on purpose:
the latter is the convention for GUI applications with a bundle identifier,
while command line tools — git and gh among them — live in `~/.config` there
just as they do on Linux. Keeping config apart from state is what lets you wipe
the state directory without losing your rules.

The CA goes with the machine rather than the project: `--ca-dir` on `tunnel
serve` (`caDir` in the library), or `TUNNEL_CA_DIR`, and otherwise the user
config directory in the table above, wherever the other three went. A device
that trusts it once then trusts every tunnel started here, and a project's
`.tunnel/` holds no private key. A CA an older tunnel left in a project's
`.tunnel/` is taken over as the machine's when the machine has none yet; [The
CA certificate](devices.md#the-ca-certificate) has the details.

`--data-dir DIR` on `tunnel serve`, `dataDir` in the library, moves the data
alone, wherever the other two went: servers that each have a `--config-dir` of
their own and share one `--data-dir` replay the same recordings. Every session
directory holds a `.changed` file that each write rewrites. A server reads a
session once and keeps it, and this file is how it notices what another server
recorded, imported or deleted there.

An instance a server opens ([Several devices at
once](record-replay.md#several-devices-at-once)) keeps its `config.json` in
`instances/<name>/` under the server's config directory and its
`requests.jsonl` in `instances/<name>/` under the server's state directory,
which in a project's `.tunnel/` are one directory; its data and its CA are the
server's. `instances.json` in the server's config directory holds each
instance's two ports, by name, so that they outlive a restart; `tunnel
instances rm NAME` removes an instance's files and its line there.

The server logs all four on startup, the first line of `tunnel ls` prints
them, and `GET /__admin__/health` reports them.

> ⚠️ Recorded calls and proxied responses are captured verbatim, so these files
> routinely hold real hostnames, auth headers, session cookies and user data
> from whatever backend you pointed at. Keep them out of version control and
> out of bug reports. Every `.tunnel/` that `tunnel init` creates ignores
> itself: it holds a `.gitignore` of `*`.
