import { formatDiagnostics, redact } from '../src/shared/diagnostics';

describe('redact', () => {
    it.each([
        ['C:\\Users\\ice', 'found node at: C:\\Users\\ice\\AppData\\node.exe', 'found node at: ~\\AppData\\node.exe'],
        ['C:\\Users\\ice', '{"cwd":"c:\\\\users\\\\ice\\\\Vault"}', '{"cwd":"~\\\\Vault"}'],
        ['C:\\Users\\ice', 'C:/Users/ice/Vault', '~/Vault'],
        ['/Users/ice', '/Users/ice/Vault /Users/icecream/x', '~/Vault /Users/icecream/x'],
    ])('replaces the home folder %s in: %s', (home, text, expected) => {
        expect(redact(text, home)).toBe(expected);
    });

    it('leaves text alone when the home folder is unknown', () => {
        expect(redact('/a/b', '')).toBe('/a/b');
        expect(redact('/a/b', '/')).toBe('/a/b');
    });

    it.each([
        'Authorization: Bearer SECRETVALUE',
        'http://127.0.0.1:5/?password=SECRETVALUE&x=1',
        '{"apiKey":"SECRETVALUE"}',
        'CODEBUDDY_AUTH_TOKEN=SECRETVALUE',
        '--api-key SECRETVALUE',
        'https://user:SECRETVALUE@example.com/x',
        'using sk-SECRETVALUE1234567890',
        'eyJhbGciOi.SECRETVALUE.c2lnbmF0dXJl',
        'mail SECRETVALUE@example.com',
        'Authorization: Basic SECRETVALUE==',
        'authorization: Token SECRETVALUE',
        '{"Proxy-Authorization":"Digest user=x, response=SECRETVALUE"}',
        String.raw`{\"Authorization\":\"Basic SECRETVALUE\"}`,
        'Cookie: a=1; session=SECRETVALUE',
        '{"password":"two words, SECRETVALUE}&"}',
        String.raw`{"password":"quote \" SECRETVALUE"}`,
        String.raw`{\"password\":\"two words SECRETVALUE\"}`,
        '{"password":"cut off SECRETVALUE',
        "secret='two words SECRETVALUE'",
        'PASSWORD=a,b}c&SECRETVALUE',
        'AWS_SECRET_ACCESS_KEY=SECRETVALUE',
        '--api-key "two words SECRETVALUE"',
    ])('hides secrets and addresses: %s', (text) => {
        expect(redact(text, '/Users/ice')).not.toContain('SECRETVALUE');
    });

    // 请求摘要会截断到 300 字，JSON 可能不完整，所以整段去掉
    it('drops MCP server settings even when the line was cut off', () => {
        const line = '[WB] acp 请求: session/new {"cwd":"/v","mcpServers":[{"name":"x","env":[{"name":"K","value":"SECRETVA...';
        expect(redact(line, '/Users/ice')).toBe('[WB] acp 请求: session/new {"cwd":"/v","mcpServers":<hidden>');
        expect(redact('{"cwd":"/v","mcpServers":[]}', '/Users/ice')).toBe('{"cwd":"/v","mcpServers":[]}');
    });

    it('only hides the value, not the fields around it', () => {
        expect(redact('{"password":"a b","model":"auto"}', '/Users/ice')).toBe('{"password":<hidden>,"model":"auto"}');
    });

    it('keeps ordinary log text readable', () => {
        const line = '[10:00:00] [WB] acp stderr: 401 Authentication required (token-type:Bearer,token-length:18)';
        expect(redact(line, '/Users/ice')).toBe(line);
    });
});

describe('formatDiagnostics', () => {
    it('puts the environment first and redacts every line', () => {
        const text = formatDiagnostics({ Workbuddian: '2.7.3', CLI: '/Users/ice/bin/codebuddy' }, ['[WB] cwd /Users/ice/v'], '/Users/ice');
        expect(text).toBe('Workbuddian: 2.7.3\nCLI: ~/bin/codebuddy\n\n[WB] cwd ~/v');
    });

    it('says so when there are no logs', () => {
        expect(formatDiagnostics({ OS: 'darwin' }, [], '/Users/ice')).toBe('OS: darwin\n\n(no logs)');
    });
});
