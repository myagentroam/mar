import { translate } from '../service/locale-preference-service';

// Proxy URLs may contain credentials. Reveal only on explicit request in the current field.
export function socks5InputProps(maxLength = 2048) {
  return {
    type: 'password',
    showPassword: true,
    passwordToggleLabel: translate('marAgentModels.showPassword'),
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: false,
    maxlength: Math.min(maxLength, 2048),
    placeholder: translate('marAgentModels.codexProxyPlaceholder')
  } as const;
}
