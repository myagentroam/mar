export const systemConfigurationEnUS = {
  generated: {
    systemConfigurationPage: {
      searchTitle: 'SearXNG settings',
      searchConfigure: 'Configure',
      searchDescription: 'Set engines, language and SafeSearch for built-in search.',
      searchScope:
        'These defaults apply to built-in search across the deployment, not to model providers’ web search. Selected engines are not an access allowlist.',
      searchEngines: 'Search engines',
      searchLanguage: 'Search language',
      searchSafety: 'SafeSearch',
      searchDefault: 'Use defaults',
      searchAuto: 'Auto-detect',
      searchAll: 'All languages',
      searchOff: 'Off',
      searchModerate: 'Moderate',
      searchStrict: 'Strict',
      searchUnavailable:
        'Could not load search options. Check that SearXNG is enabled and reachable.',
      searchRetry: 'Retry',
      searchResetNotice: 'Saving will restore the default built-in search settings for everyone.',
      searchReset: 'Restore defaults',
      searchTooLarge: 'Configuration too large. Select fewer engines.',
      searchInvalidStored:
        'The saved search settings could not be read. Choose new settings or keep the defaults, then save.',
      searchStale: 'A selection is no longer available. Choose another option or restore defaults.',
      manageRuntimeSettings: 'Manage runtime settings.',
      unableToLoadSystemConfiguration: 'Unable to load system configuration',
      systemConfigurationSaved: 'System configuration saved',
      unableToSaveSystemConfiguration: 'Unable to save system configuration',
      systemConfiguration: 'System Configuration',
      refresh: 'Refresh',
      setting: 'Setting',
      description: 'Description',
      value: 'Value',
      actions: 'Actions',
      edit: 'Edit',
      save: 'Save',
      htmlPreviewOrigin: 'HTML preview origin',
      htmlPreviewOriginDescription:
        'Empty uses the Console origin, where HTML runs with your permissions. A separate origin must route previews to this Server.',
      htmlPreviewOriginPlaceholder: 'https://preview.example.com (leave empty for current origin)',
      htmlPreviewOriginInvalid:
        'Enter an HTTP or HTTPS origin without a path, or leave this empty.',
      htmlPreviewCurrentOrigin: 'Current Console origin',
      nodeUpgradeRegistry: 'Node upgrade npm registry',
      nodeUpgradeRegistryDescription:
        'Manual and idle auto-upgrades use this registry to check and install versions. Both Server and nodes need access.',
      nodeUpgradeRegistryInvalid: 'Enter an HTTPS URL without credentials, a query or a fragment.',
      restoreRegistry: 'Restore default',
      nodeIdleUpgrade: 'Idle auto-upgrade',
      nodeIdleUpgradeDescription: 'When enabled, nodes restart and upgrade when idle.',
      smtp: 'Email SMTP configuration',
      smtpDescription: 'Configure the deployment-wide SMTP sending service.',
      smtpPlaceholder: 'SMTP connection configuration',
      smtpInvalid: 'SMTP configuration exceeds the allowed length.',
      smtpEnable: 'Enable email sending',
      smtpHost: 'SMTP host',
      smtpHostInvalid: 'Enter a valid SMTP hostname.',
      smtpPort: 'Port',
      smtpPortInvalid: 'Enter a port from 1 to 65535.',
      smtpTls: 'TLS mode',
      smtpFrom: 'Sender address',
      smtpFromInvalid: 'Enter a valid sender email address.',
      smtpFromName: 'Sender name',
      smtpFromNameInvalid:
        'The sender name must not contain a newline and must be at most 128 characters.',
      smtpUsername: 'Authentication username (optional)',
      smtpUsernameInvalid:
        'The username must not contain a newline and must be at most 320 characters.',
      smtpPassword: 'Authentication password (optional)',
      smtpPasswordKeep: 'Leave blank to keep the saved password',
      smtpPasswordInvalid:
        'Enter a password for a new username; leave blank to retain the password for the same username. Maximum 1,024 characters.',
      smtpDisableTitle: 'Disable email sending',
      smtpDisableConfirmation:
        'The saved SMTP settings and password will be deleted. You will need to enter them again to re-enable email.',
      smtpDialogHint:
        'Passwords are hidden after saving. Leave blank to keep the saved password when the username is unchanged. Test email uses the saved configuration.',
      mailTemplates: 'Email templates',
      mailTemplateView: 'View email templates',
      mailTemplateBuiltIn:
        'Built-in test and notification templates are read-only. The preview shows the email as sent.',
      mailTemplateSample: 'Template text',
      mailPreviewSample: 'Email preview',
      mailTemplateEmpty: 'No built-in email templates found. Check the Server database migration.',
      mailTest: 'Send test email',
      mailTestSend: 'Send test',
      mailTestAccepted:
        'The SMTP server accepted the test email; inbox delivery is not guaranteed.',
      mailAddressInvalid: 'Enter a valid email address.',
      mailAddress: 'Recipient email',
      mailTemplate: 'Test template',
      mailKindTest: 'Test',
      mailKindNotification: 'Notification',
      mailSubject: 'Subject',
      mailBody: 'Plain-text body',
      mailPreviewMessage: 'Example notification message',
      mailOperationFailed: 'Email operation failed'
    }
  }
} as const;
