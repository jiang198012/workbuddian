import { parseMcpServers, serializeMcpServers, activeMcpServers, parseClipboardServers, extractMcpNames, filterMcpServersByNames, mcpMention } from '../src/shared/mcpServers';

describe('parseMcpServers', () => {
    it('parses stdio servers with args and env record', () => {
        const servers = parseMcpServers('[{"name":"a","command":"npx","args":["-y","pkg"],"env":{"K":"V"}}]');
        expect(servers).toEqual([{ name: 'a', command: 'npx', args: ['-y', 'pkg'], env: [{ name: 'K', value: 'V' }], disabled: undefined }]);
    });
    it('tolerates junk and non-array', () => {
        expect(parseMcpServers('')).toEqual([]);
        expect(parseMcpServers('{}')).toEqual([]);
        expect(parseMcpServers('[{"command":"node"}]')).toEqual([]); // 无 name 丢弃
    });
    it('keeps disabled flag', () => {
        expect(parseMcpServers('[{"name":"a","disabled":true}]')[0].disabled).toBe(true);
    });
});

describe('serializeMcpServers / activeMcpServers', () => {
    it('roundtrips and filters disabled on injection', () => {
        const servers = parseMcpServers('[{"name":"a","command":"c","args":[],"env":[]},{"name":"b","command":"d","args":[],"env":[],"disabled":true}]');
        expect(activeMcpServers(servers)).toEqual([{ name: 'a', command: 'c', args: [], env: [] }]);
        expect(serializeMcpServers(servers)).toContain('"disabled":true');
    });
});

describe('parseClipboardServers', () => {
    it('parses mcpServers wrapper form', () => {
        const text = '{"mcpServers":{"fs":{"command":"npx","args":["-y","@mcp/fs"]}}}';
        expect(parseClipboardServers(text).map((s) => s.name)).toEqual(['fs']);
    });
    it('parses single-server form', () => {
        expect(parseClipboardServers('{"name":"x","command":"node"}').map((s) => s.name)).toEqual(['x']);
    });
    it('rejects junk', () => {
        expect(parseClipboardServers('not json')).toEqual([]);
    });
});

describe('extractMcpNames (R10 context-saving MCP)', () => {
    it('extracts @mcp/name references from message text, deduped in order', () => {
        expect(extractMcpNames('用 @mcp/filesystem 看文件，再 @mcp/fetch 取网页，重复 @mcp/filesystem'))
            .toEqual(['filesystem', 'fetch']);
    });
    it('ignores @[[note]] and plain @ and /slash', () => {
        expect(extractMcpNames('@[[笔记]] @mcp/fs /model @')).toEqual(['fs']);
    });
    it('returns empty for no references', () => {
        expect(extractMcpNames('普通消息')).toEqual([]);
        expect(extractMcpNames('')).toEqual([]);
    });
});

describe('filterMcpServersByNames (R10 context-saving MCP)', () => {
    const servers = parseMcpServers('[{"name":"fs","command":"c","args":[],"env":[]},{"name":"fetch","command":"d","args":[],"env":[]}]');
    it('filters to matching names, case-insensitive, preserving order', () => {
        expect(filterMcpServersByNames(servers, ['FETCH']).map((s) => s.name)).toEqual(['fetch']);
        expect(filterMcpServersByNames(servers, ['fs', 'fetch']).map((s) => s.name)).toEqual(['fs', 'fetch']);
    });
    it('returns empty for no matches or empty names', () => {
        expect(filterMcpServersByNames(servers, ['nope'])).toEqual([]);
        expect(filterMcpServersByNames(servers, [])).toEqual([]);
    });
});

describe('mcpMention (@ 下拉插入的 MCP 引用)', () => {
    // 2026-11-22 审阅发现：下拉插入的是 @名称，extractMcpNames 只认 @mcp/名称，按引用注入从不生效
    it('inserts a token that extractMcpNames recognises', () => {
        expect(mcpMention('filesystem')).toBe('mcp/filesystem');
        expect(extractMcpNames(`读一下 @${mcpMention('filesystem')} 里的文件`)).toEqual(['filesystem']);
    });

    it('keeps fields of URL-based servers when the list is edited (WB-06)', () => {
        const json = '[{"name":"remote","type":"http","url":"http://127.0.0.1:9/mcp","headers":[{"name":"a","value":"b"}]}]';
        const [server] = parseMcpServers(json);
        server.disabled = true;
        const saved = JSON.parse(serializeMcpServers([server]))[0];
        expect(saved).toMatchObject({ name: 'remote', type: 'http', url: 'http://127.0.0.1:9/mcp', headers: [{ name: 'a', value: 'b' }], disabled: true });
        server.disabled = undefined;
        expect(activeMcpServers([server])).toEqual([]); // ACP 不接受远程形态，不能当成空命令的 stdio 发出去
    });
});
