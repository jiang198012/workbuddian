import type { CodebuddyProvider } from './codebuddy';
import type { GenericAcpProvider } from './generic';
import type { HermesProvider } from './hermes';

export type ChatProvider = CodebuddyProvider | HermesProvider | GenericAcpProvider;
