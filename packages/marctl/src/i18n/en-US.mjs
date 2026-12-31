const configurationHelp = `Authorization:
  Node access is available only in MAR-launched terminals and Workspace Agent Runs;
  scheduled runs use the task owner. MAR supplies short-lived user credentials.
  External terminals and persistent administrator keys are not supported.`;

export default Object.freeze({
  help: `marctl — MyAgentRoam command-line interface

Usage:
  marctl [options] <command> [arguments]
  marctl help [command]

Commands:
  agents   Inspect and coordinate Sessions in the current Workspace.
  workspaces  Discover authorized Workspaces
  nodes    List accessible Nodes and their connection status.
  ssh      Open a Node terminal or execute a remote command.
  computer Run a JavaScript desktop script on an authorized Node desktop and save PNG results.
  scp      Copy files and directories between this machine and Nodes, or between Nodes.
  version  Print the installed CLI package version.
  help     Show help for the CLI or a command.

Options:
  -h, --help       Show help and exit.
  -V, --version    Print the CLI package version and exit.

Examples:
  marctl nodes
  marctl ssh <node> uname -a
  marctl scp ./artifact.bin <node>:/tmp/artifact.bin
  marctl --version
  marctl help ssh

Aliases:
  marnodes  Equivalent to the nodes command.
  marssh    Equivalent to the ssh command.
  marscp    Equivalent to the scp command.

${configurationHelp}

Notes:
  Help and version work offline without configuration or authorization.
  Put local help/version options before a Node or file endpoint.
  Each alias shows only its own command help. Use marctl help <command> for details.
  Remote access uses authorized Node Terminal transport, not system SSH or SCP.`,
  commandHelp: Object.freeze({
    computer: `{program} — Run a Cua JavaScript script on an authorized Node desktop

{program} [--no-reuse] <node> <output-directory>
  --no-reuse       Bypass the connection pool for this invocation only.
  Requires the same Node access as SSH and the Computer Use switch on the target Node.
  Use an existing output directory. Send one JSON line at a time on stdin.
  code is the body of an async function in the native Cua script engine: the upstream
  cua namespace (cua.call, cua.getApp, cua.listApps, cua.listWindows, cua.sleep,
  cua.launch) plus mar.screenshot() for the primary display; window pictures come from
  app.getState({include_screenshot:true}). Select up to four attachments with
  mar.display(capture); otherwise the last four captures are returned. A successful
  script without captures gets a primary-display screenshot. stdout lists local PNG paths;
  mar.save(capture) returns a temporary path on the target Node instead.
  A script that fails with a Driver-reported error still prints its report, with ok:false
  and the calls it made. Keep stdin open. Optional timeoutMs is 100..120000 and defaults
  to 30000. On EOF or disconnect, an already dispatched script finishes before
  the desktop is released. On OUTCOME_UNKNOWN, reconnect and observe; do not replay.
`,
    agents: `{program} — Coordinate Agents in the current MAR Workspace

Usage:
  {program} start [-m <text> | --message-file <file|->]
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
  {program} view [<id>] [--json]

Management:
  {program} config [<id>] [--model-id <id>] [--effort <value>] [--json]
  {program} rename [<id>] --title <name> [--json]
  {program} prompt get|clear [<id>] [--json]
  {program} prompt set [<id>] (-m <text> | --message-file <file|->) [--json]
  {program} automation list [--current | --session <session-id>]
    [--cursor <cursor>] [--limit <1..100>] [--json]
  {program} automation get --task <task-id> [--json]
  {program} automation runs --task <task-id> [--page <page>] [--json]
  {program} automation create --name <name> --triggers-file <file|->
    (-m <text> | --message-file <file|->) [--json]
    [--session <session-id> | --new-session --runner <runner>
      (--model-id <id> | --default-model) [--effort <value>]]
  {program} automation update --task <task-id>
    --expected-revision <revision> [--name <name>] [--triggers-file <file|->]
    [-m <text> | --message-file <file|->] [--json]
  {program} approval decide <id> --run <run-id> --approval <approval-id>
    --decision <approve|reject> [--json]
  {program} wait <id> --run <run-id> [--until approval] --timeout <duration>
  {program} goal get|clear <id> [--json]
  {program} goal set <id> (-m <text> | --message-file <file|->) [--json]
  {program} current | show [<id>] | graph [<id>]
  {program} history [<id>] [--cursor <cursor>] [--limit <1..100>] [--json]
  {program} search [--session <id> | --all] [--limit <1..100>] [--json]
    [--] <query>
  {program} history [<id>]
    (--message-ref <ref> | --segment-id <id> --item-id <id>) [--json]
    [--query=<query>]

Input and results:
  Search defaults to the current Session; --all searches all known Sessions
  (including children) in the authorized Workspace. Without a current Session,
  use --session or --all. Search returns up to 20 hits by default; partial
  and truncated indicate incomplete coverage and omitted hits.
  Put options before -- when searching for a literal such as --help.
  With a history anchor, --query=<query> keeps the match in the excerpt.
  See the Workbench docs for clickable mar-session references in replies.
  From an Agent, omit --runner to use the calling Agent's type.
  From a terminal, specify --runner or --parent.
  Without --runner, the parent Session supplies the Agent type.
  Agents start a child by default. --relation peer starts an independent
  Session and cannot be combined with --parent. An explicit child from a
  terminal requires --parent; otherwise a terminal with no parent starts a root.
  Start returns without waiting.
  For another Workspace add --node ID --workspace ID after the action
  and any Session ID.
  Specify --runner for independent starts. No parent is inferred.
  Send defaults to --steer for timely communication or course correction.
  If it cannot deliver in place, Node may interrupt the current execution.
  --goal sets or replaces a Goal; --clear-goal clears it. Send can update a Goal
  without text; omitted Goal is unchanged. Stop targets the current execution
  and clears the target Session Goal.
  Wait defaults to direct-child completion and 30s; 0ms is a snapshot.
  Positive timeouts use the requested duration; maximum is 5m.
  Waiting does not stop the task.
  -m and --message-file are exclusive; files use UTF-8 and - reads stdin.
  Schedule list covers the Workspace by default. --current requires a Session.
  Schedule creation defaults to the current Session; --new-session creates a
  Session at each trigger. Specify at least one field when updating a task.
  --triggers-file reads a JSON array. hourly uses minutes (0..59); other
  entries use one HH:mm. Creation uses the Node time zone; updates keep it.
  once requires a date; weekly uses weekdays (0..6), monthly monthDays (1..31).
  Supplying it on update replaces all triggers. Only one input may read stdin.
  List defaults to the containing tree, including idle Sessions. Without a
  current Session it defaults to active; explicit tree requires a Session.
  Active includes running and sleeping Sessions in the current Workspace.
  List returns currentAgentId (null without a Session), flat sessions and
  truncated. Limit defaults to 10, maximum 100; no cursor or pagination.
  Active Sessions come first, then recent activity descending.
  Configuration and prompt changes apply to future executions.
  Reserve --queue for explicitly requested deferred input: it is consumed after
  current work and earlier queued inputs finish. With an active Goal it is
  not consumed until that Goal exits.
  Acceptance does not guarantee immediate processing.
  An accepted message normally needs no separate acknowledgment or receipt
  check.
  While children run, prefer meaningful, non-overlapping work; wait when needed
  to unblock or finish and no other meaningful local task work remains.

  show --json includes session.status, session.modelId, session.effort,
  session.title, session.runId, session.recentTools, session.queuedCount and
  session.latestMessage. List entries have id, parentSessionId, title and
  status; wait may include progress. View omits Run and Execution IDs.
  Status is RUNNING/IDLE/SLEEPING. In history, segments[].items[] with
  kind === "assistant_message" expose payload.text.

Exit codes: 1 failure, 2 input, 3 authorization, 4 unsupported, 5 timeout,
  6 unknown outcome, 130 cancelled wait or search.
  --json prints one result or error.`,
    nodes: `{program} — List accessible Nodes

Usage:
  {program} [options]

Options:
  -h, --help       Show help and exit.
  -V, --version    Print the CLI package version and exit.

Examples:
  {program}

Output:
  Tab-separated columns: ID, NAME, STATUS, PLATFORM.
  Includes offline Nodes for which the current user has terminal permission.

${configurationHelp}`,
    ssh: `{program} — Open a terminal or execute a remote command

Usage:
  {program} [options] <node> [command [arg...]]

Arguments:
  <node>          An authorized Node ID or an exact, unique Node name.
  [command ...]   A command for the remote shell; omit it for an interactive shell.

Options (before <node>):
  --no-reuse       Bypass the connection pool for this invocation; keep direct connections enabled.
  -T               Disable PTY for commands (the default).
  -n               Send EOF instead of reading stdin for commands.
  -o BatchMode=yes Use noninteractive authentication (the default).
  -o ConnectTimeout=N  Timeout in seconds per setup request and attachment, not command runtime.
  -N               Do not run a command; required for port forwarding.
  -f               Run forwarding in the background and print its PID when ready.
  -L [bind:]port:host:hostport  Listen here; connect to the target from the Node.
  -R [bind:]port:host:hostport  Listen on the Node; connect to the target from here.
  -h, --help       Show help and exit.
  -V, --version    Print the CLI package version and exit.

Examples:
  {program} ubuntu-develop
  {program} ubuntu-develop uname -a
  {program} ubuntu-develop "echo hello && whoami"
  {program} -fN -L 18080:localhost:8080 ubuntu-develop

Notes:
  Names must be unique across accessible Nodes, including offline Nodes; use an ID on conflict.
  Remote arguments are joined with spaces. Quote shell expressions for your local shell.
  Remote --help, -h, and --version are not local options. Remote status is preserved. Client connection errors return 255.
  Commands run as the Node service account; login accounts, privilege escalation, and SSH
  connection options such as -t, -p, and -i are unsupported. No SSH port is required.
  Connection setup has a timeout, but attached commands have no runtime or output-idle timeout.
  Commands are not retried. Exit or unrecoverable disconnection closes the terminal;
  this is not a background-job service.
  Forwarding uses Node Relay and the same Node access as remote commands.

${configurationHelp}`,
    scp: `{program} — Copy files and directories

Usage:
  {program} [options] <source>... <destination>

Arguments:
  <source>        Local or authorized Node files or directories.
  <destination>   A local file/directory or an authorized Node endpoint.
  Node endpoints: <node>:<path> (relative to the service account home) or <node>://<absolute-path>.
  <node> is an ID or an exact, unique name, including offline Nodes.
  At least one endpoint must be a Node. Linux and Windows paths are supported.

Options:
  -r              Copy directories recursively, without following symlinks.
  -p              Preserve source permissions and access/modification times.
  -q              Suppress progress output (already the default).
  --no-reuse       Bypass the connection pool for this copy; place before the first endpoint.
  -h, --help       Show help and exit; place before the first endpoint.
  -V, --version    Print the CLI package version and exit; place before the first endpoint.
  --              Stop parsing options; remote filename patterns still apply.

Examples:
  {program} -r ./dist dev:~/
  {program} 'dev:/tmp/*.log' ./
  {program} a.txt b.txt dev:
  {program} ./artifact.bin ubuntu-develop:/tmp/artifact.bin
  {program} ubuntu-develop:/tmp/artifact.bin ./
  {program} -p linux:/tmp/artifact.bin "windows://C:/Artifacts/"

Notes:
  Multiple sources and remote filename patterns require an existing directory.
  Use an ID or explicit URI for a one-letter Node. Symlinks and SSH options are rejected.
  Existing directories receive the source name. Files overwrite atomically one by one;
  check for partial results before retrying. Use -p to replace existing permissions.
  Upgrade this CLI, Server and Node together for structured copy tasks and binary transfer.
  This is not system SCP.
  File access uses the Node service account's permissions. Checksums are verified before
  atomic publication; pre-publication failures leave that file unchanged. Forced termination
  may leave a temporary file. Transfers are not retried.

${configurationHelp}`,
    version: `marctl — MyAgentRoam CLI version

Usage:
  {program} [options]
  marctl --version
  marctl -V

Options:
  -h, --help       Show help and exit.
  -V, --version    Print the CLI package version and exit.

Examples:
  {program}
  marctl --version

Output:
  marctl <version>

Prints the installed Node package version on one line, followed by a newline.
No configuration, authorization, or Server connection is required.`
  }),
  nodesHeader: 'ID\tNAME\tSTATUS\tPLATFORM',
  connected: 'connected',
  disconnected: 'disconnected',
  tcpForwardReady: 'Forwarding is ready on {address}. Press Ctrl+C to stop.',
  tcpForwardBackgroundReady: 'Forwarding is ready on {address} in the background (PID {pid}).',
  errors: Object.freeze({
    sessionOutcomeUnknown:
      'The delivery outcome is unknown. Inspect Session state/history before retrying.',
    sessionMessageInvalid:
      'The message must be non-empty and within the length limit; input files must be readable UTF-8.',
    sessionWaitUnknown: 'The specified Run could not be confirmed. Inspect Session state/history.',
    sessionWaitCancelled: 'Waiting was cancelled; the target Run was not stopped.',
    sessionWaitTimeout: 'Waiting timed out; the target Run was not stopped.',
    sessionApprovalUnsupported: 'This Node does not provide pending approval observations.',

    userContextUnavailable: 'This Node session has no valid marctl user authorization.',
    sessionContextRequired: 'No current Session is available; specify a Session ID explicitly.',
    sessionSearchScopeRequired: 'No current Session is available; use --session <id> or --all.',
    sessionSearchCancelled: 'History search was cancelled.',
    scheduleListContextRequired: 'No current Session is available; use --session <session-id>.',
    scheduleContextRequired: 'No current Session is available; use --session or --new-session.',
    scheduleTriggersInvalid:
      'Provide a non-empty JSON array (UTF-8, at most 64,000 characters) with --triggers-file.',
    serverUrlInvalid: 'MAR_CTL_SERVER_URL is invalid.',
    serverUrlTransport: 'MAR_CTL_SERVER_URL must use HTTP or HTTPS.',
    serverUrlOrigin: 'MAR_CTL_SERVER_URL must be an origin without credentials or query data.',
    fetchUnavailable: 'Fetch is unavailable in this Node.js runtime.',
    serverInvalidNodes: 'The server returned an invalid node list.',
    serverInvalidManifest: 'The server returned an invalid node manifest.',
    terminalCommandInvalid: 'The terminal command is invalid.',
    terminalSequenceInvalid: 'The terminal sequence is invalid.',
    terminalTicketInvalid: 'The terminal ticket is invalid.',
    terminalIdInvalid: 'The terminal identifier is invalid.',
    nodeIdInvalid: 'The node identifier is invalid.',
    nodeNameAmbiguous: 'Multiple accessible nodes share that name; use a node ID.',
    nodeNotFound: 'No accessible node matches this ID or name.',
    terminalSizeInvalid: 'The terminal size is invalid.',
    serverInvalidTerminalId: 'The server returned an invalid terminal identifier.',
    serverInvalidTicket: 'The server returned an invalid terminal ticket.',
    serverInvalidJson: 'The server returned invalid JSON.',
    serverTimeout: 'The marctl server did not respond before the control request timeout.',
    serverUnreachable: 'The marctl server could not be reached.',
    serverRejected: 'The marctl server rejected the request.',
    terminalConnectionStart: 'The terminal connection could not be started.',
    terminalConnectionOpen: 'The terminal connection could not be opened.',
    terminalAttachTimeout: 'The terminal did not attach before the connection setup timeout.',
    terminalAttachConnection: 'The terminal connection failed during attachment.',
    terminalAttachLost: 'The terminal connection was lost during attachment.',
    terminalRemoteError: 'The remote terminal reported an error.',
    terminalClosedBeforeAttach: 'The remote terminal closed before attachment.',
    terminalFrameInvalid: 'The terminal frame was invalid.',
    computerDirectory: 'The output directory must already exist.',
    computerInput: 'Computer Use input exceeds the size limit.',
    computerCleanupFailed: 'The script completed, but desktop cleanup failed. Do not replay it.',
    computerUnknown:
      'The outcome of the desktop action is unknown. Reconnect and observe again. Do not replay the script.',
    computerServerVersionUnsupported:
      'This Server speaks an older Computer Use version than marctl; upgrade the Server.',
    terminalBinaryFrame: 'The terminal requires a binary frame.',
    terminalBinaryUnavailable:
      'Binary copy requires a Server and Node that support pipe terminals.',
    terminalConnectionFailed: 'The terminal connection failed.',
    terminalConnectionLost: 'The terminal connection was lost.',
    terminalUnexpectedFrame: 'The remote terminal sent an unexpected frame.',
    terminalInputFailed: 'The terminal input could not be sent.',
    terminalResizeFailed: 'The terminal resize could not be sent.',
    terminalInteractiveRequired: 'An interactive terminal is required.',
    terminalInteractiveInit: 'The interactive terminal could not be initialized.',
    terminalCloseFailed: 'The remote terminal could not be closed.',
    terminalSessionFailed: 'The terminal session failed.',
    terminalDirectUnsafeFallback:
      'Direct terminal setup could not be safely canceled after OPEN; relay fallback was skipped.',
    invalidArguments: 'Invalid command arguments.',
    sessionDeliveryRequired: 'Send requires exactly one of --steer or --queue, even when idle.',
    sshCommandRequired: 'Specify a command with -T or -n.',
    sshOptionsUnsupported: 'This SSH option is not supported. See marssh --help.',
    tcpForwardArguments:
      'Use -N and optionally -f with one -L or -R [bind:]port:host:hostport before the Node, without a command or --no-reuse.',
    tcpForwardFailed: 'TCP forwarding failed or disconnected.',
    scpOptionsUnsupported: 'This SCP option is not supported by the Node Terminal transport.',
    scpOpenInvalid: 'Invalid copy parameters.',
    commandFailed: 'The command failed.'
  })
});
