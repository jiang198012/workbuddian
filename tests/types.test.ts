import { DEFAULT_SETTINGS, migrateSettings, isObject, getString, getNumber, getBoolean, getErrorMessage, normalizePersistedData, exportSettings, parseImportedSettings, MAX_PASTED_IMAGE_KEEP, type Conversation } from '../src/types';
import { resolveConversationWorkspace } from '../src/shared/chatWorkspace';

describe('DEFAULT_SETTINGS', () => {
    it('should accept empty codebuddyPath', () => {
        expect(DEFAULT_SETTINGS.codebuddyPath).toBe('');
    });
    it('should have sensible cliTimeoutMinutes', () => {
        expect(DEFAULT_SETTINGS.cliTimeoutMinutes).toBe(5);
    });
    it('should have empty nodePath by default', () => {
        expect(DEFAULT_SETTINGS.nodePath).toBe('');
    });
    it('should have vault context injection on by default', () => {
        expect(DEFAULT_SETTINGS.injectVaultContext).toBe(true);
    });
    it('should have current note link injection off by default', () => {
        expect(DEFAULT_SETTINGS.injectCurrentNoteLink).toBe(false);
    });
    it('should default model to auto', () => {
        expect(DEFAULT_SETTINGS.model).toBe('auto');
    });
    it('should default primaryColor to empty string', () => {
        expect(DEFAULT_SETTINGS.primaryColor).toBe('');
    });
    it('should default contextWindowSize to 200000', () => {
        expect(DEFAULT_SETTINGS.contextWindowSize).toBe(200000);
    });
    it('should default permissionMode to default', () => {
        expect(DEFAULT_SETTINGS.permissionMode).toBe('default');
    });
    it('should default language to auto', () => {
        expect(DEFAULT_SETTINGS.language).toBe('auto');
    });
    it('should have settings version 15', () => {
        expect(DEFAULT_SETTINGS.version).toBe(15);
    });
    it('should default customInstruction to empty string', () => {
        expect(DEFAULT_SETTINGS.customInstruction).toBe('');
    });
    it('should default pastedImageKeep to 20', () => {
        expect(DEFAULT_SETTINGS.pastedImageKeep).toBe(20);
    });
    it('should default input height management to automatic 30-200px', () => {
        expect(DEFAULT_SETTINGS.inputAutoResize).toBe(true);
        expect(DEFAULT_SETTINGS.inputMinHeight).toBe(30);
        expect(DEFAULT_SETTINGS.inputMaxHeight).toBe(200);
    });
});

describe('hermesCliPath 迁移（v13 → v14）', () => {
    it('hermesCliPath 缺省补空串，其余字段保留', () => {
        const migrated = migrateSettings({ backend: 'hermes' } as never);
        expect(migrated.hermesCliPath).toBe('');
        expect(migrated.backend).toBe('hermes');
    });
    it('hermesCliPath 非法类型回落默认', () => {
        const migrated = migrateSettings({ hermesCliPath: 42 } as never);
        expect(migrated.hermesCliPath).toBe('');
    });
    it('hermesCliPath 合法字符串保留', () => {
        const migrated = migrateSettings({ hermesCliPath: '/opt/hermes/bin/hermes' } as never);
        expect(migrated.hermesCliPath).toBe('/opt/hermes/bin/hermes');
    });
});

describe('migrateSettings', () => {
    it('should return defaults for null', () => {
        const r = migrateSettings(null);
        expect(r.codebuddyPath).toBe('');
        expect(r.cliTimeoutMinutes).toBe(DEFAULT_SETTINGS.cliTimeoutMinutes);
        expect(r.nodePath).toBe(DEFAULT_SETTINGS.nodePath);
        expect(r.injectVaultContext).toBe(DEFAULT_SETTINGS.injectVaultContext);
        expect(r.injectCurrentNoteLink).toBe(DEFAULT_SETTINGS.injectCurrentNoteLink);
        expect(r.model).toBe(DEFAULT_SETTINGS.model);
        expect(r.version).toBe(DEFAULT_SETTINGS.version);
    });

    it('should return defaults for non-object values', () => {
        expect(migrateSettings('string')).toEqual(DEFAULT_SETTINGS);
        expect(migrateSettings(123)).toEqual(DEFAULT_SETTINGS);
    });

    it('should merge stored values', () => {
        const r = migrateSettings({
            codebuddyPath: '/custom/codebuddy',
            cliTimeoutMinutes: 10,
            nodePath: '/usr/local/bin/node',
            injectVaultContext: false,
            injectCurrentNoteLink: true,
            model: 'glm-5.2'
        });
        expect(r.codebuddyPath).toBe('/custom/codebuddy');
        expect(r.cliTimeoutMinutes).toBe(10);
        expect(r.nodePath).toBe('/usr/local/bin/node');
        expect(r.injectVaultContext).toBe(false);
        expect(r.injectCurrentNoteLink).toBe(true);
        expect(r.model).toBe('glm-5.2');
    });

    it('should ignore invalid cliTimeoutMinutes', () => {
        expect(migrateSettings({ cliTimeoutMinutes: 0 }).cliTimeoutMinutes).toBe(DEFAULT_SETTINGS.cliTimeoutMinutes);
        expect(migrateSettings({ cliTimeoutMinutes: -5 }).cliTimeoutMinutes).toBe(DEFAULT_SETTINGS.cliTimeoutMinutes);
        expect(migrateSettings({ cliTimeoutMinutes: '10' }).cliTimeoutMinutes).toBe(DEFAULT_SETTINGS.cliTimeoutMinutes);
    });

    it('should ignore invalid injectVaultContext/injectCurrentNoteLink types', () => {
        expect(migrateSettings({ injectVaultContext: 'yes' }).injectVaultContext).toBe(DEFAULT_SETTINGS.injectVaultContext);
        expect(migrateSettings({ injectCurrentNoteLink: 1 }).injectCurrentNoteLink).toBe(DEFAULT_SETTINGS.injectCurrentNoteLink);
    });

    it('should no longer output a maxConversations field', () => {
        const r = migrateSettings({ maxConversations: 20 }) as unknown as Record<string, unknown>;
        expect(r.maxConversations).toBeUndefined();
    });

    it('should reset version to current', () => {
        const r = migrateSettings({ version: 1 });
        expect(r.version).toBe(DEFAULT_SETTINGS.version);
    });

    it('should default primaryColor to empty when missing', () => {
        expect(migrateSettings({}).primaryColor).toBe('');
    });
    it('should preserve a valid primaryColor', () => {
        expect(migrateSettings({ primaryColor: '#a855f7' }).primaryColor).toBe('#a855f7');
    });
    it('should reset non-string primaryColor to empty', () => {
        expect(migrateSettings({ primaryColor: 123 }).primaryColor).toBe('');
        expect(migrateSettings({ primaryColor: { r: 1 } }).primaryColor).toBe('');
    });
    it('should default contextWindowSize to 200000 when missing', () => {
        expect(migrateSettings({}).contextWindowSize).toBe(200000);
    });
    it('should preserve a valid contextWindowSize', () => {
        expect(migrateSettings({ contextWindowSize: 500000 }).contextWindowSize).toBe(500000);
    });
    it('should reset an invalid contextWindowSize to the default', () => {
        expect(migrateSettings({ contextWindowSize: 0 }).contextWindowSize).toBe(200000);
        expect(migrateSettings({ contextWindowSize: -1 }).contextWindowSize).toBe(200000);
        expect(migrateSettings({ contextWindowSize: '200000' }).contextWindowSize).toBe(200000);
    });
    it('should default permissionMode to default when missing', () => {
        expect(migrateSettings({}).permissionMode).toBe('default');
    });
    it('should preserve a valid permissionMode', () => {
        expect(migrateSettings({ permissionMode: 'plan' }).permissionMode).toBe('plan');
        expect(migrateSettings({ permissionMode: 'bypassPermissions' }).permissionMode).toBe('bypassPermissions');
    });
    it('should reset an invalid permissionMode to default', () => {
        expect(migrateSettings({ permissionMode: 'nonsense' }).permissionMode).toBe('default');
        expect(migrateSettings({ permissionMode: 123 }).permissionMode).toBe('default');
    });
    it('should default language to auto when missing', () => {
        expect(migrateSettings({}).language).toBe('auto');
    });
    it('should preserve a valid language', () => {
        expect(migrateSettings({ language: 'zh' }).language).toBe('zh');
        expect(migrateSettings({ language: 'en' }).language).toBe('en');
    });
    it('should reset an invalid language to auto', () => {
        expect(migrateSettings({ language: 'fr' }).language).toBe('auto');
        expect(migrateSettings({ language: 5 }).language).toBe('auto');
    });
    it('should migrate an older stored version up to 15', () => {
        expect(migrateSettings({ version: 4 }).version).toBe(15);
    });
    it('should preserve valid input height settings', () => {
        const migrated = migrateSettings({ inputAutoResize: false, inputMinHeight: 48, inputMaxHeight: 320 });
        expect(migrated.inputAutoResize).toBe(false);
        expect(migrated.inputMinHeight).toBe(48);
        expect(migrated.inputMaxHeight).toBe(320);
    });
    it('should fall back to input height defaults for invalid settings', () => {
        const migrated = migrateSettings({ inputAutoResize: 'yes', inputMinHeight: 0, inputMaxHeight: 48 });
        expect(migrated.inputAutoResize).toBe(true);
        expect(migrated.inputMinHeight).toBe(30);
        expect(migrated.inputMaxHeight).toBe(200);
    });
    it('should default customInstruction to empty when missing', () => {
        expect(migrateSettings({}).customInstruction).toBe('');
    });
    it('should preserve a valid customInstruction', () => {
        expect(migrateSettings({ customInstruction: 'be concise' }).customInstruction).toBe('be concise');
    });
    it('should reset a non-string customInstruction to empty', () => {
        expect(migrateSettings({ customInstruction: 123 }).customInstruction).toBe('');
    });
    it('should fill pastedImageKeep default when missing', () => {
        expect(migrateSettings({}).pastedImageKeep).toBe(20);
    });
    it('should keep 0 as unlimited', () => {
        expect(migrateSettings({ pastedImageKeep: 0 }).pastedImageKeep).toBe(0);
    });
    it('should keep a valid in-range value', () => {
        expect(migrateSettings({ pastedImageKeep: 50 }).pastedImageKeep).toBe(50);
        expect(migrateSettings({ pastedImageKeep: MAX_PASTED_IMAGE_KEEP }).pastedImageKeep).toBe(MAX_PASTED_IMAGE_KEEP);
    });
    it('should fall back to default for out-of-range, fractional or non-number values', () => {
        expect(migrateSettings({ pastedImageKeep: -1 }).pastedImageKeep).toBe(20);
        expect(migrateSettings({ pastedImageKeep: 501 }).pastedImageKeep).toBe(20);
        expect(migrateSettings({ pastedImageKeep: 1.5 }).pastedImageKeep).toBe(20);
        expect(migrateSettings({ pastedImageKeep: '30' }).pastedImageKeep).toBe(20);
        expect(migrateSettings({ pastedImageKeep: NaN }).pastedImageKeep).toBe(20);
    });
});

describe('type helpers', () => {
    describe('isObject', () => {
        it('returns true for plain objects', () => {
            expect(isObject({})).toBe(true);
            expect(isObject({ a: 1 })).toBe(true);
        });

        it('returns false for arrays, null, and primitives', () => {
            expect(isObject(null)).toBe(false);
            expect(isObject([])).toBe(false);
            expect(isObject('string')).toBe(false);
            expect(isObject(123)).toBe(false);
        });
    });

    describe('getString', () => {
        it('returns string values', () => {
            expect(getString({ key: 'value' }, 'key')).toBe('value');
        });

        it('returns undefined for non-strings', () => {
            expect(getString({ key: 123 }, 'key')).toBeUndefined();
            expect(getString({}, 'missing')).toBeUndefined();
        });
    });

    describe('getNumber', () => {
        it('returns number values', () => {
            expect(getNumber({ key: 42 }, 'key')).toBe(42);
        });

        it('returns undefined for non-numbers', () => {
            expect(getNumber({ key: '42' }, 'key')).toBeUndefined();
            expect(getNumber({}, 'missing')).toBeUndefined();
        });
    });

    describe('getBoolean', () => {
        it('returns boolean values', () => {
            expect(getBoolean({ key: true }, 'key')).toBe(true);
            expect(getBoolean({ key: false }, 'key')).toBe(false);
        });

        it('returns undefined for non-booleans', () => {
            expect(getBoolean({ key: 'true' }, 'key')).toBeUndefined();
            expect(getBoolean({ key: 1 }, 'key')).toBeUndefined();
            expect(getBoolean({}, 'missing')).toBeUndefined();
        });
    });

    describe('getErrorMessage', () => {
        it('extracts Error message', () => {
            expect(getErrorMessage(new Error('boom'))).toBe('boom');
        });

        it('returns string as-is', () => {
            expect(getErrorMessage('plain string')).toBe('plain string');
        });

        it('falls back to default for unknown values', () => {
            expect(getErrorMessage(null)).toBe('未知错误');
            expect(getErrorMessage({})).toBe('未知错误');
        });
    });

    describe('normalizePersistedData', () => {
        it('returns empty object for invalid input', () => {
            expect(normalizePersistedData(null)).toEqual({});
            expect(normalizePersistedData('string')).toEqual({});
        });

        it('preserves conversations array', () => {
            const conversations: Conversation[] = [{ id: '1', title: 't', sessionId: '', messages: [], createdAt: 0, updatedAt: 0 }];
            expect(normalizePersistedData({ conversations })).toEqual({ conversations });
        });

        it('normalizes settings object', () => {
            const result = normalizePersistedData({ settings: { codebuddyPath: '/path' } });
            expect(result.settings?.codebuddyPath).toBe('/path');
            expect(result.settings?.version).toBe(DEFAULT_SETTINGS.version);
        });
    });

    describe('exportSettings', () => {
        it('serializes settings to JSON that round-trips through migrateSettings', () => {
            const json = exportSettings(DEFAULT_SETTINGS);
            expect(JSON.parse(json)).toEqual(DEFAULT_SETTINGS);
            expect(migrateSettings(JSON.parse(json))).toEqual(DEFAULT_SETTINGS);
        });
    });
});

describe('v11+ MCP/agents settings', () => {
    it('defaults new JSON settings to empty string', () => {
        const s = migrateSettings({});
        expect(s.mcpServersJson).toBe('');
        expect(s.customAgentsJson).toBe('');
        expect(s.version).toBe(15);
    });
    it('defaults allowedExternalPaths to empty and filters non-strings (WB-002)', () => {
        expect(migrateSettings({}).allowedExternalPaths).toEqual([]);
        expect(migrateSettings({ allowedExternalPaths: ['/a', 1, '/b'] }).allowedExternalPaths).toEqual(['/a', '/b']);
    });
    it('keeps stored JSON strings, falls back on non-string', () => {
        expect(migrateSettings({ mcpServersJson: '[{"name":"x"}]' }).mcpServersJson).toBe('[{"name":"x"}]');
        expect(migrateSettings({ mcpServersJson: 42 }).mcpServersJson).toBe('');
        expect(migrateSettings({ customAgentsJson: '{"a":{}}' }).customAgentsJson).toBe('{"a":{}}');
    });
});

describe('thoughtLevel setting', () => {
    it('defaults to enabled and tolerates junk', () => {
        expect(migrateSettings({}).thoughtLevel).toBe('enabled');
        expect(migrateSettings({ thoughtLevel: 42 }).thoughtLevel).toBe('enabled');
        expect(migrateSettings({ thoughtLevel: 'high' }).thoughtLevel).toBe('high');
    });
});

describe('conversation workspace', () => {
    it('uses global settings when a conversation has no overrides', () => {
        expect(resolveConversationWorkspace(DEFAULT_SETTINGS)).toEqual({
            model: 'auto',
            permissionMode: 'default',
            thoughtLevel: 'enabled',
            customInstruction: '',
            injectVaultContext: true,
            injectCurrentNoteLink: false,
        });
    });

    it('applies valid per-conversation overrides and ignores invalid enum values', () => {
        expect(resolveConversationWorkspace(DEFAULT_SETTINGS, {
            model: 'deepseek-v4-pro',
            permissionMode: 'bypassPermissions',
            thoughtLevel: 'high',
            customInstruction: 'be concise',
            injectVaultContext: false,
            injectCurrentNoteLink: true,
        })).toEqual({
            model: 'deepseek-v4-pro',
            permissionMode: 'bypassPermissions',
            thoughtLevel: 'high',
            customInstruction: 'be concise',
            injectVaultContext: false,
            injectCurrentNoteLink: true,
        });
        expect(resolveConversationWorkspace(DEFAULT_SETTINGS, { permissionMode: 'invalid' as never, thoughtLevel: 'invalid' })).toEqual({
            model: 'auto',
            permissionMode: 'default',
            thoughtLevel: 'enabled',
            customInstruction: '',
            injectVaultContext: true,
            injectCurrentNoteLink: false,
        });
    });
});

describe('parseImportedSettings', () => {
    it('round-trips an exported file', () => {
        const settings = { ...DEFAULT_SETTINGS, cliTimeoutMinutes: 42 };
        expect(parseImportedSettings(exportSettings(settings))).toEqual(settings);
    });

    it('rejects files that are not exported settings instead of silently resetting everything (WB-35)', () => {
        for (const text of ['{"foo":1}', '[]', '123', 'null', '{bad']) {
            expect(() => parseImportedSettings(text)).toThrow();
        }
    });
});
