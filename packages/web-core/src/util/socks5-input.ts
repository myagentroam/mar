import { translate } from '../service/locale-preference-service';

// Proxy URLs may contain credentials. Keep them masked in every editor.
export function socks5InputProps(maxLength = 2048) {
  return {
    type: 'password',
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: false,
    maxlength: Math.min(maxLength, 2048),
    placeholder: translate('marAgentModels.codexProxyPlaceholder')
  } as const;
}
