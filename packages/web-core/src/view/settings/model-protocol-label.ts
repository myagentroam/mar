import { modelProtocolChoice } from '../../service/codex-credential-management-service';
import { translate } from '../../service/locale-preference-service.js';
export function protocolLabel(model: Parameters<typeof modelProtocolChoice>[0]): string {
  const protocol = modelProtocolChoice(model);
  return translate(
    protocol === 'CODEX'
      ? 'marAgentModels.protocolCodex'
      : protocol === 'CHATGPT'
        ? 'marAgentModels.chatgptCredential'
        : protocol === 'GROK'
          ? 'marAgentModels.grokProtocol'
          : protocol === 'OPENAI_RESPONSES'
            ? 'marAgentModels.protocolOpenAI'
            : 'marAgentModels.protocolAnthropic'
  );
}
