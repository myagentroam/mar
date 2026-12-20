import { zip } from '../../../packages/server-core/test/support/connector-zip.js';

/** Portable upload fixture. Exercise the host's actual script scopes without calling a provider. */
export function speechFixture() {
  const kinds = ['asr', 'tts'];
  const scripts = kinds.map((kind) => ({
    name: 'mar-voice-' + kind,
    file: 'skills/' + kind + '/scripts/mar-voice-' + kind + '.mjs',
    credentials: [kind + 'ApiKey', 'proxy']
  }));
  const hidden = { type: 'string', writeOnly: true, 'x-labelKey': 'Key' };
  const oneOf = ['Fixture', 'Alternate'].map((engine) => ({
    required: ['engine', 'voice'],
    properties: {
      engine: { type: 'string', const: engine, 'x-labelKey': 'Engine' },
      voice: { type: 'string', enum: ['alloy', 'cedar'], default: 'alloy', 'x-labelKey': 'Voice' },
      asrApiKey: hidden,
      ttsApiKey: hidden,
      socks5Url: { ...hidden, format: 'socks5-url', 'x-labelKey': 'Proxy' }
    }
  }));
  const manifest = {
    id: 'speech-tools',
    name: 'Speech fixture',
    version: '1.0.0',
    manifestVersion: 1,
    runtimeApiVersion: 1,
    configVersion: 1,
    scripts,
    skills: kinds.map((name) => ({ name, requiredTools: ['run_command'] })),
    credentials: {
      asrApiKey: { type: 'API_KEY', field: 'asrApiKey' },
      ttsApiKey: { type: 'API_KEY', field: 'ttsApiKey' },
      proxy: { type: 'SOCKS5_URL', field: 'socks5Url' }
    },
    configSchema: { type: 'object', additionalProperties: false, oneOf }
  };
  const files: [string, string][] = [
    ['connector.json', JSON.stringify(manifest)],
    ['SKILL.md', '---\nname: speech-tools\ndescription: Check bindings\n---\nCheck settings.']
  ];
  for (const [i, script] of scripts.entries()) {
    const kind = kinds[i]!;
    files.push(
      [
        'skills/' + kind + '/SKILL.md',
        '---\nname: ' + kind + '\ndescription: Test ' + kind + '\n---\nRun the fixture.'
      ],
      [
        script.file,
        `
    const handle=process.env.NODE_CONNECTOR_MAR_VOICE_${kind.toUpperCase()}_HANDLE;
    const read=path=>fetch(process.env.NODE_CONNECTOR_ENDPOINT+path,{redirect:'error',headers:{authorization:'Bearer '+handle}});
    const config=await (await read('/config')).json();
    if(config.engine!=='Fixture') process.exit(70);
    if(process.argv[2]==='--list-voices')console.log(JSON.stringify({defaultVoice:config.voice,voices:['alloy','cedar']}));
    else if(await (await read('/credentials/${kind}ApiKey')).text()!=='test-${kind}' || (await read('/credentials/${kind === 'tts' ? 'asr' : 'tts'}ApiKey')).status!==404 || !(await read('/credentials/proxy')).ok)process.exit(71);
  `
      ]
    );
  }
  return zip(files);
}
