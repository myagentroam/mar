export interface MailTemplate {
  readonly id: string;
  readonly kind: 'TEST' | 'NOTIFICATION';
  readonly locale: 'zh-CN' | 'en-US';
  readonly name: string;
  readonly subject: string;
  readonly body: string;
  readonly revision: number;
  readonly isDefault: boolean;
}

export function createMailTemplateManagementService(
  request: <T>(path: string, init?: RequestInit) => Promise<T>
) {
  function load(signal: AbortSignal) {
    return request<readonly MailTemplate[]>('/api/mail/templates', { signal });
  }
  async function preview(
    template: MailTemplate,
    message: string,
    signal: AbortSignal
  ): Promise<{
    readonly subject: string;
    readonly text: string;
    readonly html: string;
  }> {
    return request('/api/mail/templates/preview', {
      signal,
      method: 'POST',
      body: JSON.stringify({ templateId: template.id, message })
    });
  }
  async function test(email: string, templateId: string): Promise<void> {
    await request('/api/mail/test', {
      method: 'POST',
      body: JSON.stringify({ email, templateId })
    });
  }
  return { load, preview, test };
}
