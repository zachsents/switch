# switch-ext-hosts

A machine's state and its jobs, from the machine itself, in one call: what a turn used to gather
over ssh probe by probe. It runs on every machine (`every`), Linux or macOS, so each has its own
tools, `hosts-<machine>_…`:

- `status`: OS, kernel, CPU and cores, uptime, load, memory, swap, free disk, whether sudo needs a
  password, the Switch release and extensions there, the busiest processes, and its jobs by name and
  pid. `job` adds a job's log's last lines; `match` lists the processes whose command line holds
  some words.
- `run`: starts a shell command as a named job, detached, at a lower priority, its output in a log.
  One that kills by name (`pkill`, `killall`, a kill of what `pgrep` lists) is refused.
- `watch`: watches a process already running as a named job, by pid or by words in its command.
- `forget`: forgets an ended job, or stops a running one.

Each job's end is `hosts.job_ended` (its exit code when it was started here, and its log's last
lines), and wakes a turn in the space that asked (`hosts.wake`) unless `notify` is false.

A [Switch](https://switch.ax) extension, built on [switch-ext-kit](../../packages/kit).

## Develop

```sh
bun install
bun run check
bun start   # serves MCP on stdio
```
