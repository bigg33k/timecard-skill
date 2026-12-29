# timecard

Works out how long you and Claude spent on each project, from the transcripts Claude Code already
keeps. There is nothing to start or stop.

It integrates with [timesheet](https://github.com/bigg33k/timesheet), a small self-hosted app for
tracking time by client and creating invoices. Map a project to a client, and timecard can send its
daily hours there once you approve them. This is optional: reports work without it, and nothing is
sent anywhere else.

```bash
bin/timecard report          # today; also yesterday, week, month, all
bin/timecard report --from 2026-12-01 --to 2026-12-15
bin/timecard doctor          # check the numbers against Claude Code's own timer
bin/timecard --help
```

In Claude Code, `/timecard:timecard` does the same, or just ask how long you worked on something.

Needs Node 22.18 or later. There are no runtime dependencies.

## Install

This folder is a Claude Code plugin. Link it, then start a new session:

```bash
ln -s "$PWD" ~/.claude/skills/timecard
```

That adds the skill, puts `timecard` on Claude's PATH, and saves new time in the background whenever
a session starts. Remove the link to uninstall. The ledger is kept.

## Clients and projects

Only map client work. Folders without a client are personal: they show in reports but are never
billable.

```bash
bin/timecard projects                                  # folders and what they're mapped to
bin/timecard map ~/dev/shop --client "Acme" --name "Web shop"
bin/timecard map ~/dev/sense --name "Sense" --subfolders
bin/timecard map ~/dev/games --ignore                  # leave out of reports
```

Clients come from the [timesheet](https://github.com/bigg33k/timesheet) app at `TIMECARD_TIMESHEET_URL` (default
`http://localhost:3001`). Mapping changes past reports too, and can be changed at any time.

## Billing

Billing needs [timesheet](https://github.com/bigg33k/timesheet) running. Follow its README to set it
up, and add your clients there first. It has no login, so keep it on a network you trust.

```bash
bin/timecard preview week                # shows what would be sent, and sends nothing
bin/timecard describe 2026-12-28 "Acme / Web shop" "Checkout fixes"   # optional
bin/timecard push week --plan 1a2b3c4d5e # sends exactly what that preview showed
```

Each client project becomes one entry per day, rounded to the nearest quarter hour. Claude's time
while you were away isn't billed. Pushing again updates the same entries if more time was recorded.

A push is refused if anything changed since the preview. It never deletes entries, and leaves alone
any that you invoiced, edited, deleted or entered by hand. If you rename or remap a project after
sending it, delete the old entry in the timesheet app first. Until then that day is held back, so
the same time isn't billed twice.

## Time outside Claude Code

```bash
bin/timecard add 45m "Call about launch" --project ~/dev/shop --date yesterday
bin/timecard entries
bin/timecard remove 3
```

Time you add counts in full, even if it overlaps recorded time.

## How time is counted

- **You:** from Claude finishing to your next action, if that's within 10 minutes (`--idle`).
  Longer gaps count as zero.
- **Claude:** from your prompt to the end of the turn, minus time spent waiting for your answers.
  Silences over 30 minutes don't count. Waiting for you to approve a tool does.
- **Claude (away):** Claude's time that isn't within the idle cutoff of something you did, in any
  session.
- **Suggested:** your time plus Claude's while you were around. Overlaps count once, and minutes
  shared by several projects are split evenly, so recorded time never exceeds real
  elapsed time.

The first prompt of a session has nothing before it, so the time spent writing it isn't counted.
Neither is anything outside Claude Code, such as browser testing or meetings, unless you add it.

Time belongs to the git repository Claude was working in, or to the folder if there isn't one.

## Where data lives

`~/.timecard/ledger.db` (set `TIMECARD_HOME` to move it). It holds times, folders, branches and
session titles, plus your mappings,
added time, descriptions and what was sent to the timesheet app. It never holds prompts or replies. It keeps history after Claude Code deletes old
transcripts, but only for transcripts it has already read, which the plugin does for you.

## Development

`scripts/verify.sh` runs every check. `src/transcript.ts` is the only file that knows Claude Code's
transcript format, which is undocumented and may change.

## License

[MIT](LICENSE)
