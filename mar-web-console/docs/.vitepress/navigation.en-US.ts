export const enSidebar = [
  {
    text: 'Getting Started',
    items: [
      { text: 'What Is MyAgentRoam?', link: '/en-US/getting-started/overview' },
      { text: 'npm Quick Start', link: '/en-US/getting-started/npm-quick-start' },
      { text: 'Before You Deploy', link: '/en-US/getting-started/prerequisites' },
      {
        text: 'Deploy MyAgentRoam Server and Web',
        link: '/en-US/getting-started/server-installation'
      },
      { text: 'First Sign-in and Password Change', link: '/en-US/getting-started/first-login' },
      { text: 'Connect Your First Node', link: '/en-US/getting-started/connect-node' },
      { text: 'Register Your First Workspace', link: '/en-US/getting-started/register-workspace' },
      {
        text: 'Start Your First Agent Session',
        link: '/en-US/getting-started/first-agent-session'
      },
      { text: 'Next Steps', link: '/en-US/getting-started/next-steps' }
    ]
  },
  {
    text: 'Core Concepts',
    items: [
      { text: 'Where Tasks Run and Data Is Stored', link: '/en-US/concepts/architecture' },
      { text: 'Nodes and Workspaces', link: '/en-US/concepts/node-and-workspace' },
      { text: 'Sessions, Runs, and Message Queues', link: '/en-US/concepts/session-run-turn' },
      { text: 'Choosing an Agent and Resuming a Session', link: '/en-US/concepts/runner-control' },
      { text: 'Files, Git, and Terminals', link: '/en-US/concepts/files-git-terminal' },
      {
        text: 'Users, Organizations, and Resource Access',
        link: '/en-US/concepts/permissions-and-sharing'
      },
      { text: 'Environment Secrets and Injection Order', link: '/en-US/concepts/secrets' },
      {
        text: 'Data, Credentials, and Security Boundaries',
        link: '/en-US/concepts/data-and-security'
      }
    ]
  },
  {
    text: 'Work and Chat',
    items: [
      { text: 'Work Mode, Nodes, and Workspaces', link: '/en-US/workbench/navigation' },
      { text: 'MAR Mini Apps', link: '/en-US/workbench/mini-apps' },
      { text: 'Develop a MAR Mini App', link: '/en-US/workbench/mini-app-development' },
      { text: 'MAR UI catalog', link: '/en-US/workbench/mini-apps/ui' },
      { text: 'Build a workbench extension', link: '/en-US/workbench/mini-apps/extension' },
      { text: 'Create a workbench theme', link: '/en-US/workbench/mini-apps/theme' },
      { text: 'Authorize workbench debugging', link: '/en-US/workbench/mini-apps/workbench' },
      { text: 'Extension runtime API', link: '/en-US/workbench/mini-apps/api' },
      { text: 'Find and Configure Skills and MCP', link: '/en-US/workbench/skills' },
      { text: 'Create and Manage Sessions', link: '/en-US/workbench/sessions' },
      { text: 'Sending and Queuing Messages', link: '/en-US/workbench/composer' },
      { text: 'Context, Compact, and Plan', link: '/en-US/workbench/context-and-plan' },
      {
        text: 'References, Folders, and Attachments',
        link: '/en-US/workbench/file-reference-and-attachment'
      },
      { text: 'Conversations, Tools, and Notifications', link: '/en-US/workbench/conversation' },
      {
        text: 'Choose an Environment and Start a Chat',
        link: '/en-US/workbench/hosted-conversations'
      },
      { text: 'Browse, Search, and Manage Files', link: '/en-US/workbench/files' },
      { text: 'Git Changes and Diff', link: '/en-US/workbench/git-changes' },
      { text: 'Git History', link: '/en-US/workbench/git-history' },
      { text: 'Workspace Terminals', link: '/en-US/workbench/terminal' },
      { text: 'View a Node Remote Desktop', link: '/en-US/workbench/remote-desktop' },
      { text: 'Use the Workspace Browser', link: '/en-US/workbench/browser' },
      { text: 'Continue on Mobile', link: '/en-US/workbench/mobile' }
    ]
  },
  {
    text: 'Agent Guide',
    items: [
      { text: 'Choose an Agent', link: '/en-US/runners/overview' },
      { text: 'Install, Configure, and Use OpenCode', link: '/en-US/runners/opencode' },
      { text: 'Install, Configure, and Use Codex', link: '/en-US/runners/codex' },
      { text: 'Install, Configure, and Use Claude Code', link: '/en-US/runners/claude-code' },
      { text: 'Configure and Use MAR Agent', link: '/en-US/runners/mar-agent' },
      { text: 'Agent or Model Unavailable', link: '/en-US/runners/runner-troubleshooting' }
    ]
  },
  {
    text: 'Deployment and Operations',
    items: [
      { text: 'Production Deployment and Reverse Proxy', link: '/en-US/deployment/production' },
      { text: 'Install and Register a Node', link: '/en-US/deployment/node-installation' },
      { text: 'Run a Linux Node with systemd', link: '/en-US/deployment/node-linux' },
      { text: 'Run a Windows Node with Task Scheduler', link: '/en-US/deployment/node-windows' },
      { text: 'Run a macOS Node with launchd', link: '/en-US/deployment/node-macos' },
      { text: 'Upgrade MyAgentRoam', link: '/en-US/deployment/upgrade' },
      { text: 'Backup and Restore', link: '/en-US/deployment/backup-restore' },
      { text: 'Network, TLS, and WebSocket', link: '/en-US/deployment/network' },
      { text: 'Production Security Checklist', link: '/en-US/deployment/security-checklist' }
    ]
  },
  {
    text: 'Node Operations Tools',
    items: [{ text: 'Manage Nodes with marctl', link: '/en-US/operations/marctl' }]
  },
  {
    text: 'Administration Guide',
    items: [
      { text: 'Account Security and Sign-in Sessions', link: '/en-US/administration/account' },
      { text: 'Manage Nodes and Workspaces', link: '/en-US/administration/nodes-workspaces' },
      {
        text: 'Manage Conversation Templates',
        link: '/en-US/administration/conversation-templates'
      },
      {
        text: 'Maintain a Conversation Template Workspace',
        link: '/en-US/administration/template-workspace-maintenance'
      },
      { text: 'Manage Environment Secrets', link: '/en-US/administration/secrets' },
      {
        text: 'Configure SMTP Email and Notification Templates',
        link: '/en-US/administration/email-notifications'
      },
      {
        text: 'Manage Users, Organizations, and Roles',
        link: '/en-US/administration/users-organizations'
      },
      { text: 'Configure OAuth 2.0 SSO', link: '/en-US/administration/oauth' },
      { text: 'Audit Events and Export', link: '/en-US/administration/audit' },
      { text: 'View System Status', link: '/en-US/administration/system-status' },
      { text: 'Community and Enterprise Licenses', link: '/en-US/administration/license' }
    ]
  },
  {
    text: 'Troubleshooting and Reference',
    items: [
      { text: 'Troubleshoot by Symptom', link: '/en-US/troubleshooting/quick-diagnosis' },
      {
        text: 'Node Registration or Connection Problems',
        link: '/en-US/troubleshooting/node-offline'
      },
      { text: 'Workspace, File, or Git Problems', link: '/en-US/troubleshooting/workspace-files' },
      {
        text: 'Session Not Progressing or Unable to Send',
        link: '/en-US/troubleshooting/session-run'
      },
      {
        text: "Terminal Won't Open or Keeps Disconnecting",
        link: '/en-US/troubleshooting/terminal'
      },
      { text: 'Keyboard Shortcuts', link: '/en-US/reference/keyboard-shortcuts' },
      { text: 'Statuses and Common Errors', link: '/en-US/reference/status-and-errors' },
      { text: 'Configuration Reference', link: '/en-US/reference/configuration' },
      { text: 'Ports, Paths, and Data', link: '/en-US/reference/ports-paths-data' },
      { text: 'Versions, Capacity, and Limits', link: '/en-US/reference/limits' }
    ]
  }
];
