# Record once, replay in CI

📖 [中文](zh-CN/record-replay.md)

Recording is a global switch rather than a response mode: while it is on, every
call that passes through to the real server is written to the data directory as
a file of its own. Mocked answers are already written down in the rules that
produce them, and a tunnel nobody decrypted has nothing to keep.

```bash
# 1. on your machine, with the device driving the app
tunnel record start --session acct_a
tunnel record stop
tunnel recordings ls --host api.example.com
tunnel recordings show 17

# 2. into the client's repository
tunnel recordings export -o tests/mocks/recordings --session acct_a

# 3. in CI, with no device and no backend
tunnel serve --background
tunnel recordings import tests/mocks/recordings --replace
tunnel mode replay --session acct_a    # answer from acct_a's recordings
tunnel apply tests/mocks/scenarios/empty_feed.json --replace
#    ... run the test suite against it ...
tunnel wait POST api.example.com/v5/pay --timeout 30
tunnel requests --unmatched
tunnel stop
```

A call is filed as
`recordings/<session>/<host>/<METHOD>/<path>/<seq>.json`, so the directory is
already an index and the same endpoint called twice keeps both answers. The
session separates one test account, or one batch, from another:
`record start --session acct_a` switches the current session first and then
records into it, so that a replay started afterwards reads back what was just
recorded, and `record start` without it files the calls under the session
already in hand. In CI it is `tunnel session acct_a`, or the `--session` above,
that moves a whole run from one batch to another. A loose `.json` that lies
outside a session directory names no session of its own, so `import` files it
under the current one. What `export` writes is what `import` reads; header
values are hidden on the way out unless `--raw` is given, while the copy the
server keeps for itself is verbatim, because a recording exists to be replayed.
Review what you commit: these are real responses from a real backend.

## Running in the background

```bash
tunnel serve --background --admin-port 8000 --proxy-port 8890
tunnel status                       # pid, ports, the CA, the directories, the session
tunnel stop                         # SIGTERM, wait for it, clear the record
```

The child is detached — a new session, never a fork — and everything it would
have printed goes to `tunnel.log` in the state directory, so a port it could
not bind is still readable afterwards. `tunnel.pid` next to it holds its pid
and both ports; commands with no `--base` and no `TUNNEL_BASE` read the admin
port from there, so a server started on another port is found without passing
`--base` every time.

## Several devices at once

A server's rules, script state, request log and faults are its own, so devices
tested side by side each get an instance of it: a whole tunnel, asked for by
name, with two ports, rules, state and a request log of its own, in the same
process as the server.

```bash
tunnel serve --background
tunnel mode replay --session acct_a
tunnel recordings import tests/mocks/recordings --replace
tunnel instances add phone-1
tunnel instances add phone-2
tunnel instances
#    phone-1  admin http://127.0.0.1:53104  proxy 0.0.0.0:53103
#    phone-2  admin http://127.0.0.1:53106  proxy 0.0.0.0:53105
#    ... each device proxies through its instance's port, its test cases call its admin URL ...
tunnel stop
```

- **A copy of the server.** An instance starts with the server's settings and
  rules as they are when it is made, and recording off. Asked for again, it is
  the one there is, on the same ports, as it was left. `tunnel instances add
  NAME --sync` makes it the same as the server again: its own rules go, its
  script state and replay counters are cleared, its request log stays. Rules a
  test set as functions with the library are code in that process, the
  server's alone: neither a new instance nor `--sync` copies them.
- **The CA and the recordings.** Every instance signs with the server's CA, so
  a device that trusts it works with any of them, and `tunnel ca reset` holds
  for all of them at once. They replay the server's recordings, from its data
  directory. What to avoid is two instances recording into one session at the
  same time: each names its files by its own request numbers, and one
  overwrites the other's.
- **Addresses.** An instance's admin API is the one this page describes, on
  its own port: a command reaches it with `--instance NAME`, or with `--base`
  and its admin URL, and an MCP tool with its `instance` argument. `POST
  /__admin__/instances` answers with both of an instance's addresses whether
  it made it or found it, so a test run asks for its device's at the start
  rather than keeping them. A script needs no address: `ctx.requests()` reads
  the log of the instance it runs in.
- **Restarts.** The server keeps each instance's two ports in `instances.json`
  in its config directory and starts every instance on them again as it
  starts, so a device's proxy setting outlives a restart; a port another
  program took meanwhile is given up for another, with a warning in the log.
  `tunnel stop` stops the instances with the server; `tunnel instances rm
  NAME` stops one and removes its files.
- **Names.** Letters, digits, dot, dash and underscore, as a session's. An
  instance is a directory, so a name that is another's but for case is
  refused. An instance opens no instances of its own.

Servers of their own, each started with a `--config-dir` of its own and one
shared `--data-dir`, work as they did; instances spare setting each one up and
stopping it.
