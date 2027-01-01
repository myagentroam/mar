export const networkUsage = `  {program} start [-m <text> | --message-file <file|->]
    [--runner <runner>] [--parent <id>] [--model-id <id>] [--effort <value>]
    [--relation child|peer]
    [--title <name>] [--goal <objective> | --clear-goal]
    [--client-message-id <id>] [--json]
  {program} send <id> [-m <text> | --message-file <file|->]
    [--steer | --queue] [--goal <objective> | --clear-goal]
    [--approval <id> --decision <approve|reject>]
    [--client-message-id <id>] [--json]
  {program} wait [<id>] [--agent <id> ...] [--mode any|all]
    [--wait-for message|completion] [--timeout <duration>] [--json]
  {program} stop <id> [--json]
  {program} list [--scope tree|active] [--query <title>]
    [--limit <1..100>] [--json]
  {program} view [<id>] [--json]`;
export const settingsUsage = `  {program} config [<id>] [--model-id <id>] [--effort <value>] [--json]
  {program} rename [<id>] --title <name> [--json]
  {program} prompt get|clear [<id>] [--json]
  {program} prompt set [<id>] (-m <text> | --message-file <file|->) [--json]`;
export const historyUsage = `  {program} approval decide <id> --run <run-id> --approval <approval-id>
    --decision <approve|reject> [--json]
  {program} wait <id> --run <run-id> [--until approval] --timeout <duration>
  {program} goal get|clear <id> [--json]
  {program} goal set <id> (-m <text> | --message-file <file|->) [--json]
  {program} current | show [<id>] | graph [<id>]
  {program} history --node N --workspace W --runner NAME --input ID
  {program} history <id> --node N --workspace W (--input ID | --turn T)
  {program} history [<id>] [--cursor <cursor>] [--limit <1..100>]
    [--cite session|N] [--json]
  {program} search [--session <id> | --all] [--limit <1..100>]
    [--cite N [--excerpt]] [--json]
    [--] <query>
  {program} history [<id>]
    (--message-ref <ref> | --segment-id <id> --item-id <id>)
    [--cite anchor] [--json]`;
