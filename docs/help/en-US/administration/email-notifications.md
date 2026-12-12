---
title: Configure SMTP Email and Notification Templates
lastUpdated: 2026-12-12
---

# Configure SMTP Email and Notification Templates

An administrator can configure deployment-wide SMTP under **Admin → System Configuration** and view built-in email templates. The Server sends email; SMTP credentials are not provided to Nodes, the browser, or Agents.

## Configure and test

**A test sends real email using the saved settings, not unsaved edits.** Use an address you control. The values below are examples. Enter your provider's settings in the form and keep the password out of messages and repositories.

1. The value column for **Email SMTP configuration** shows only `-`. Select **Edit** to enter the host, port, TLS mode, sender address, sender name, and optional authentication in separate fields. These fields are still saved as one SMTP configuration. For example:

   ```json
   {
     "host": "smtp.example.com",
     "port": 587,
     "tls": "STARTTLS",
     "from": "agent@example.com",
     "fromName": "MyAgentRoam",
     "username": "agent@example.com",
     "password": "your-app-password"
   }
   ```

   `STARTTLS` requires a TLS upgrade; `TLS` encrypts from the start. Enable email sending, complete the fields, then save. The password is not shown again; on a later edit, leave it empty to retain it only if the authentication account is unchanged. Switch off **Enable email sending** and save to clear the SMTP configuration and disable delivery. This action requires confirmation because the saved password will be deleted.

2. Select **View email templates** in the configuration dialog to browse the built-in Chinese and English test and notification templates. The preview shows the same formatted email sent to recipients. Templates cannot be edited or replaced; sent messages include styled HTML and a plain-text alternative. Notification subjects support `{{title}}`; message bodies support `{{message}}`, `{{userName}}`, `{{workspaceName}}`, and `{{email}}`.
3. Select **Send test email** in the template dialog, choose a test template, and enter a single recipient address. The test uses the **saved** SMTP configuration. Success means the SMTP server accepted the message; it does not guarantee inbox delivery. Only administrators can test, and test sends are rate-limited.

If delivery fails, check network access from the Server, the SMTP port, TLS mode, certificate, and provider-specific application password. Saving the configuration does not send an email.

## Agent notification tool

In an authorized ordinary Workspace session, `mar_notification.send_notification` creates an in-app notification linked to the source session. It cannot select channels, recipients, or templates. For MAR Agent, only the main session gets this tool. Subagents can report to their parent, and the main session can decide whether to notify the user if the tool is available.

The tool requires `message` and accepts an optional `title` (default: MyAgentRoam) and `label` (`review_requested` or `urgent`).

```json
{ "title": "Build complete", "message": "The requested task is complete." }
```

To receive email, enable it in [Settings → Notification preferences](../workbench/navigation.md#notification-preferences). Email goes to the signed-in account’s saved address only when all workbenches are offline. Approval and question prompts can also use this setting. `{ "submitted": true }` confirms only the in-app record; delivery may fail without affecting the record. Do not automatically resubmit after an uncertain result or include secrets.

Enterprise administrators can review external delivery outcomes in the Audit Log without exposing notification content, recipient addresses, or subscription details.
